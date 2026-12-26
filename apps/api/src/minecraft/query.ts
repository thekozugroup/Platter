import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { closeQueryWorkers, runQuery } from './query-worker.js';
import { workerPool } from '../lib/worker-pool.js';

/**
 * Read a Minecraft Java status for a configured server allocation. A single
 * deadline covers queueing, DNS, the handshake and the status packet. The
 * native worker keeps the same UDP endpoint throughout both exchanges.
 */
const basicSchema = z.object({
  motd: z.string(),
  gameType: z.string(),
  map: z.string(),
  onlinePlayers: z.number().int().nonnegative(),
  maxPlayers: z.number().int().nonnegative(),
  hostPort: z.number().int().min(0).max(65535),
  hostIp: z.string(),
});
const fullSchema = basicSchema.extend({
  raw: z.record(z.string(), z.string()),
  version: z.string(),
  plugins: z.string(),
  gameId: z.string(),
  // The server may return fewer names than its reported online count.
  players: z.array(z.string()).max(4096),
});
const failures = z.enum(['timeout', 'unreachable', 'malformed']);
const reportSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('basic'), stat: basicSchema }),
  z.object({ kind: z.literal('full'), stat: fullSchema }),
  z.object({ kind: z.literal('unavailable'), reason: failures }),
]);
const jobs = workerPool(8, 16, 'Too many Minecraft status checks are in progress.');

let shutdown = new AbortController();

export function closeAllQueries() {
  shutdown.abort();
  shutdown = new AbortController();
  return closeQueryWorkers();
}

export type QueryBasicStat = z.infer<typeof basicSchema>;
export type QueryFullStat = z.infer<typeof fullSchema>;
export type QueryFailure = z.infer<typeof failures>;
export type QueryOutcome<T> = { ok: true; stat: T } | { ok: false; reason: QueryFailure };

export interface QueryOptions {
  host: string;
  port: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** A remote or bridged daemon cannot serve the panel's own loopback. */
  denyLoopback?: boolean;
}

export class QueryError extends Error {
  constructor(readonly reason: QueryFailure) {
    super(
      reason === 'timeout'
        ? 'The Minecraft query timed out or was cancelled.'
        : reason === 'malformed'
          ? 'The game sent an incomplete or malformed query response.'
          : 'The Minecraft query endpoint is unavailable.',
    );
    this.name = 'QueryError';
  }
}

type Report = z.infer<typeof reportSchema>;

async function request(options: QueryOptions, full: boolean): Promise<Report> {
  const timeout = options.timeoutMs ?? 2000;
  const timeoutMs = Number.isFinite(timeout)
    ? Math.max(100, Math.min(Math.floor(timeout), 5000))
    : 2000;
  const budget = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([
    budget,
    shutdown.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  if (signal.aborted) throw new QueryError('timeout');
  const deadline = performance.now() + timeoutMs;
  const pending = jobs(async () => {
    const name = options.host.replace(/^\[(.+)\]$/, '$1');
    if (
      !name ||
      name.includes('\0') ||
      !Number.isInteger(options.port) ||
      options.port < 1 ||
      options.port > 65535
    )
      throw new QueryError('unreachable');
    // Resolve once. After DNS, Rust receives only the selected numeric
    // address. Preserve the IPv4 preference for dual-stack Java hosts.
    const host = isIP(name) ? name : (await lookup(name, { order: 'ipv4first' })).address;
    signal.throwIfAborted();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new QueryError('timeout');
    return runQuery(
      {
        host,
        port: options.port,
        full,
        // Java retains only each byte's lower nibble.
        session: randomBytes(4).readUInt32BE(0) & 0x0f0f0f0f,
        timeoutMs: remaining,
        denyLoopback: options.denyLoopback ?? false,
      },
      reportSchema,
      signal,
    );
  }, signal);

  // DNS cannot be interrupted. A cancelled caller can leave immediately,
  // but its slot stays occupied until lookup or the native process exits.
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new QueryError('timeout'));
    signal.addEventListener('abort', cancel, { once: true });
    void pending.then(
      (report) => {
        signal.removeEventListener('abort', cancel);
        resolve(report);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', cancel);
        reject(
          error instanceof QueryError
            ? error
            : new QueryError(signal.aborted ? 'timeout' : 'unreachable'),
        );
      },
    );
    if (signal.aborted) cancel();
  });
}

export async function queryBasicStat(options: QueryOptions): Promise<QueryBasicStat> {
  const result = await request(options, false);
  if (result.kind !== 'basic')
    throw new QueryError(result.kind === 'unavailable' ? result.reason : 'malformed');
  return result.stat;
}

export async function queryFullStat(options: QueryOptions): Promise<QueryFullStat> {
  const result = await request(options, true);
  if (result.kind !== 'full')
    throw new QueryError(result.kind === 'unavailable' ? result.reason : 'malformed');
  return result.stat;
}

function outcomeOf(error: unknown): { ok: false; reason: QueryFailure } {
  return { ok: false, reason: error instanceof QueryError ? error.reason : 'unreachable' };
}

/** Servers with Query disabled normally do not answer, so callers can fall back to logs. */
export async function tryQueryFull(options: QueryOptions): Promise<QueryOutcome<QueryFullStat>> {
  try {
    return { ok: true, stat: await queryFullStat(options) };
  } catch (error) {
    return outcomeOf(error);
  }
}

export async function tryQueryBasic(options: QueryOptions): Promise<QueryOutcome<QueryBasicStat>> {
  try {
    return { ok: true, stat: await queryBasicStat(options) };
  } catch (error) {
    return outcomeOf(error);
  }
}
