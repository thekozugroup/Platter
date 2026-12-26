import type { FastifyBaseLogger, FastifyPluginAsync } from 'fastify';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { prisma } from '../db.js';
import { getDriverForNode } from '../orchestration/registry.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { getGameMetrics, listGameTargets } from './players.js';
import { recordSample } from './timeseries.js';

/**
 * Two distinct jobs that both live here because both are "how healthy is Platter itself":
 *
 * 1. A Prometheus registry (`GET /system/metrics`, wired up by `routes/system.ts`) — the
 *    operational picture for whoever runs the box: request latency, driver health, how many
 *    servers are in which state.
 * 2. The collector that samples every running container's resource usage on an interval and
 *    feeds it into `services/timeseries.ts` — the data the per-server monitoring charts read.
 *
 * The distinction from `timeseries.ts` is producer vs. storage: this file decides *what* to
 * sample and *when*; that one decides how it is kept and rolled up.
 */

// ---------------------------------------------------------------------------
// Prometheus
// ---------------------------------------------------------------------------

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });

export const httpRequestDuration = new Histogram({
  name: 'platter_http_request_duration_seconds',
  help: 'HTTP request duration in seconds, by method, route and status code.',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

/**
 * Observes every request's duration. Must be registered at the Fastify root, not inside
 * one of the nested route plugins — an `onResponse` hook only sees traffic through the
 * encapsulation context it was added in, and this needs all of it. `buildApp` is where
 * that registration belongs; see the project report for this gap.
 */
export const httpMetricsPlugin: FastifyPluginAsync = async (app) => {
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    httpRequestDuration.observe(
      { method: request.method, route, status_code: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
  });
};
Object.assign(httpMetricsPlugin, {
  [Symbol.for('skip-override')]: true,
});

/**
 * Refreshed on scrape rather than pushed on every status change: a gauge's `collect`
 * callback runs (and, being async-capable, is awaited) each time the registry is read, so
 * this needs no call site anywhere else in the app to stay accurate.
 */
export const serversByStatus = new Gauge({
  name: 'platter_servers_by_status',
  help: 'Number of servers currently in each lifecycle status.',
  labelNames: ['status'] as const,
  registers: [metricsRegistry],
  async collect() {
    const rows = await prisma.server.groupBy({ by: ['status'], _count: { _all: true } });
    this.reset();
    for (const row of rows) this.set({ status: row.status }, row._count._all);
  },
});

export const driverOperationDuration = new Histogram({
  name: 'platter_driver_operation_duration_seconds',
  help: 'Duration of orchestration driver operations, by driver kind, operation and outcome.',
  labelNames: ['driver', 'operation', 'outcome'] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

/**
 * Called by `orchestration/registry.ts`, which wraps every driver it hands out — one place
 * rather than one call per method, so a driver method added later is measured for free.
 */
export function observeDriverOperation(
  driver: 'docker' | 'mock',
  operation: string,
  seconds: number,
  outcome: 'ok' | 'error' = 'ok',
): void {
  driverOperationDuration.observe({ driver, operation, outcome }, seconds);
}

/** Incremented and decremented by `routes/console.ts` as sockets open and close. */
export const websocketConnections = new Gauge({
  name: 'platter_websocket_connections',
  help: 'Currently open console websocket connections.',
  registers: [metricsRegistry],
});

/** Incremented by `services/scheduler.ts` each time a schedule fires. */
export const schedulerRuns = new Counter({
  name: 'platter_scheduler_runs_total',
  help: 'Schedule executions, by action and outcome.',
  labelNames: ['action', 'outcome'] as const,
  registers: [metricsRegistry],
});

/** What `GET /system/metrics` sends back, verbatim. */
export async function renderMetrics(): Promise<{ contentType: string; body: string }> {
  return { contentType: metricsRegistry.contentType, body: await metricsRegistry.metrics() };
}

// ---------------------------------------------------------------------------
// Usage collector — feeds services/timeseries.ts
// ---------------------------------------------------------------------------

export interface MetricsCollectorOptions {
  /** How often running containers are sampled for CPU/memory/network. */
  intervalMs?: number;
  /** Disk usage means walking a directory (or `exec`-ing `du`), so it runs far less often. */
  diskIntervalMs?: number;
  /** Player count and tick rate cost a live round-trip into the game, so slower again. */
  gameIntervalMs?: number;
  logger?: FastifyBaseLogger;
}

const DEFAULT_COLLECT_INTERVAL_MS = 10_000;
const DEFAULT_DISK_INTERVAL_MS = 60_000;
const DEFAULT_GAME_INTERVAL_MS = 60_000;
const MIN_COLLECT_INTERVAL_MS = 1000;

/** A stopped or missing container may still have files on disk. */
const HAS_DATA_DIR_STATUSES: readonly string[] = [
  'installing',
  'install_failed',
  'offline',
  'starting',
  'running',
  'stopping',
  'restarting',
  'crashed',
  'suspended',
];

const timers: NodeJS.Timeout[] = [];
let collectorLogger: FastifyBaseLogger | null = null;

const identity = { id: true, nodeId: true, createdAt: true } as const;
const processIdentity = { ...identity, containerId: true, startedAt: true } as const;
type Target = {
  id: string;
  nodeId: string;
  createdAt: Date;
  containerId?: string | null;
  startedAt?: Date | null;
};

function sameTarget(a: Target, b: Target) {
  return (
    a.nodeId === b.nodeId &&
    a.createdAt.getTime() === b.createdAt.getTime() &&
    a.containerId === b.containerId &&
    a.startedAt?.getTime() === b.startedAt?.getTime()
  );
}

/**
 * One FIFO entry per waiting server. Refresh queued targets in place so
 * a slow fleet retains its place across ticks. No barrier at the end of a
 * pass: a stuck target occupies one slot, not everybody's next interval.
 */
function sampler<T extends Target>(
  metric: string,
  limit: number,
  list: () => Promise<T[]>,
  sample: (server: T, signal: AbortSignal) => Promise<void>,
) {
  type Task = { server: T; stop: AbortController };
  const waiting = new Map<string, Task>();
  const active = new Map<string, Task & { work: Promise<void> }>();
  let listing: AbortController | null = null;
  let restart = false;

  function pump() {
    for (const [id, { server, stop }] of waiting) {
      if (active.size >= limit) break;
      // An old generation still owns this slot until its actual I/O settles.
      if (active.has(id)) continue;
      waiting.delete(id);
      const work = Promise.resolve()
        .then(() => {
          if (!stop.signal.aborted) return sample(server, stop.signal);
        })
        .catch((error) => {
          if (!stop.signal.aborted)
            collectorLogger?.warn({ err: error, serverId: id }, 'failed to sample ' + metric);
        })
        .finally(() => {
          stop.abort();
          active.delete(id);
          pump();
        });
      active.set(id, { server, stop, work });
    }
  }

  async function refresh() {
    if (listing) {
      // Restart during a database read needs exactly one fresh list.
      if (listing.signal.aborted) restart = true;
      return;
    }
    listing = new AbortController();
    try {
      const servers = await list();
      if (listing.signal.aborted) return;
      const live = new Map(servers.map((server) => [server.id, server]));
      for (const [id, task] of waiting) {
        if (!live.has(id)) {
          waiting.delete(id);
          task.stop.abort();
        }
      }
      for (const [id, task] of active) {
        const target = live.get(id);
        if (!target || !sameTarget(task.server, target)) task.stop.abort();
      }
      for (const server of servers) {
        const { id } = server;
        const task = active.get(id);
        if (task && !task.stop.signal.aborted) continue;
        const queued = waiting.get(id);
        if (queued) {
          queued.server = server;
          continue;
        }
        const stop = new AbortController();
        waiting.set(id, { server, stop });
        // A running process may go away between ticks. Keep completed
        // history, but never poll a queued endpoint after a stop event.
        // Disk samples outlive the process and have no containerId field.
        if ('containerId' in server) {
          const unsubscribe = getLogHub(id).subscribe((event) => {
            if (event.type === 'status' && event.status !== 'running') {
              if (waiting.get(id)?.stop === stop) waiting.delete(id);
              stop.abort();
            }
          });
          stop.signal.addEventListener('abort', unsubscribe, { once: true });
        }
      }
      pump();
    } catch (error) {
      if (!listing.signal.aborted)
        collectorLogger?.error({ err: error }, metric + ' collection pass failed');
    } finally {
      listing = null;
      if (restart) {
        restart = false;
        void refresh();
      }
    }
  }

  return {
    refresh,
    stop() {
      restart = false;
      listing?.abort();
      for (const task of waiting.values()) task.stop.abort();
      waiting.clear();
      for (const task of active.values()) task.stop.abort();
    },
    async once() {
      await refresh();
      while (active.size) await Promise.all(Array.from(active.values(), (task) => task.work));
    },
  };
}

// Docker stats can span a one-second sampling window. Keep enough slots
// for 250 healthy servers in ten seconds while bounding concurrent calls.
const usage = sampler(
  'container usage',
  32,
  () =>
    prisma.server.findMany({
      where: { status: 'running' },
      select: { ...processIdentity, node: true },
    }),
  async (server, lifetime) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8_000)]);
    const reading = await getDriverForNode(server.node).usage(server.id, signal);
    if (signal.aborted || !reading) return;
    if (reading.cpuPercent !== null)
      recordSample(server.id, 'cpu', reading.cpuPercent, reading.sampledAt);
    recordSample(server.id, 'memory', reading.memoryBytes, reading.sampledAt);
    // The network series stores cumulative counters.
    recordSample(server.id, 'networkRx', reading.networkRxBytes, reading.sampledAt);
    recordSample(server.id, 'networkTx', reading.networkTxBytes, reading.sampledAt);
  },
);

// Stopped games still have files on disk. A failed scan leaves a gap.
const disk = sampler(
  'disk usage',
  4,
  () =>
    prisma.server.findMany({
      where: { status: { in: [...HAS_DATA_DIR_STATUSES] } },
      select: { ...identity, node: true },
    }),
  async (server, lifetime) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60_000)]);
    const bytes = await getDriverForNode(server.node).diskUsage(server.id, signal);
    if (!signal.aborted) recordSample(server.id, 'disk', bytes, new Date());
  },
);
export const collectDiskOnce = disk.once;

// Only Java has a live count or TPS source. Leave at least half of the
// eight Query workers free for operators and the active player views.
const game = sampler('game metrics', 4, listGameTargets, async (server, signal) => {
  const at = new Date();
  const reading = await getGameMetrics(server, signal);
  if (signal.aborted || !reading) return;
  if (reading.players !== null) recordSample(server.id, 'players', reading.players, at);
  if (reading.tps !== null) recordSample(server.id, 'tps', reading.tps, at);
});

export function startMetricsCollection(options: MetricsCollectorOptions = {}): void {
  if (timers.length) return;
  collectorLogger = options.logger ?? null;
  function schedule(refresh: () => Promise<void>, interval: number) {
    const timer = setInterval(() => void refresh(), Math.max(MIN_COLLECT_INTERVAL_MS, interval));
    timers.push(timer);
    timer.unref();
    void refresh();
  }
  schedule(usage.refresh, options.intervalMs ?? DEFAULT_COLLECT_INTERVAL_MS);
  schedule(disk.refresh, options.diskIntervalMs ?? DEFAULT_DISK_INTERVAL_MS);
  schedule(game.refresh, options.gameIntervalMs ?? DEFAULT_GAME_INTERVAL_MS);
}

export function stopMetricsCollection(): void {
  for (const timer of timers.splice(0)) clearInterval(timer);
  for (const collector of [usage, disk, game]) collector.stop();
  collectorLogger = null;
}
