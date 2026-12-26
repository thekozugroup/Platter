import { invalidState } from '../lib/errors.js';
import { sampleDocker, InspectionTooLarge } from './docker-stats.js';
import { config } from '../config.js';
import { checkCs2Spec, inspectCs2Image } from './cs2-image.js';
import { isId } from '../lib/ids.js';
import { measureDiskUsage } from '../lib/storage.js';
import { serverDataDir } from '../lib/paths.js';
import path from 'node:path';
import { Socket } from 'node:net';
import { Duplex, Readable } from 'node:stream';
import Docker from 'dockerode';
import { PlatterError, type NodeResourceWarning } from '@platter/shared';
import { sharedSnapshot } from '../services/live-read.js';
import { workerPool } from '../lib/worker-pool.js';
import { LogDecoder, collectExecOutput } from './log-decoder.js';
import { openRconRelay, retryRelayCleanup, stopRelayCleanup } from './rcon-relay.js';
import { ImagePulls } from './image-pull.js';
import { withTimeout } from '../lib/async.js';
import { DRIVER_LABELS, containerNameFor } from './driver.js';
import { hostname } from 'node:os';
import type { FastifyBaseLogger } from 'fastify';
import { sameMount, verifyDataMount, type MountCheck } from './mount-check.js';
import type {
  ContainerSpec,
  ContainerState,
  ContainerUsage,
  DriverHealth,
  DriverLogLine,
  LogStreamOptions,
  OrchestrationDriver,
  PullProgress,
} from './driver.js';

/**
 * The real driver: dockerode over a unix socket or a tcp endpoint.
 *
 * Two things here are easy to get subtly wrong and expensive to debug in production —
 * demultiplexing the log stream (see `LogDecoder`) and computing usage from Docker's
 * cumulative counters (see `readUsage`). Both are commented where the reasoning is not
 * obvious from the code.
 */

const MIB = 1024 * 1024;
const NANO = 1e9;
/** Docker refuses anything below 0.01 CPU, so a smaller request is clamped, not rejected. */
const MIN_NANO_CPUS = 1e7;
const HEALTH_TIMEOUT_MS = 5000;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const CONSOLE_TIMEOUT_MS = 5000;
const DEFAULT_PIDS_LIMIT = 512;

/** Socket-level failures that mean "the node is down", not "the request was bad". */
const UNREACHABLE_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'EACCES',
  'EAI_AGAIN',
]);

export interface DockerDriverOptions {
  nodeId: string;
  /** `/var/run/docker.sock`, `unix:///var/run/docker.sock` or `tcp://host:2375`. */
  endpoint: string;
}

interface DockerFailure {
  statusCode?: number;
  code?: string;
  message?: string;
}

function failure(error: unknown): DockerFailure {
  return typeof error === 'object' && error !== null ? (error as DockerFailure) : {};
}

function statusOf(error: unknown): number | null {
  const status = failure(error).statusCode;
  return typeof status === 'number' ? status : null;
}

/** `tcp://` is Docker's spelling of "plain http on the daemon port". */
export function parseDockerEndpoint(endpoint: string): Docker.DockerOptions {
  const trimmed = endpoint.trim();
  if (trimmed.startsWith('unix://')) return { socketPath: trimmed.slice('unix://'.length) };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return { socketPath: trimmed };

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new PlatterError('bad_request', 'That node endpoint is not a valid address.');
  }
  const protocol = url.protocol === 'https:' ? 'https' : 'http';
  const port = url.port === '' ? (protocol === 'https' ? 2376 : 2375) : Number(url.port);
  return { host: url.hostname, port, protocol };
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

function numberAt(source: unknown, key: string): number | null {
  if (typeof source !== 'object' || source === null) return null;
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// A warm read can skip Docker's second snapshot. Retain only raw counters
// for that exact physical container, never a percentage or a usage response.
const MAX_CPU_INTERVAL = 20_000;
const MAX_CPU_SAMPLES = 1024;
const BOOT_CHECK_MARGIN_MS = 750;
const SINGLE_READ_BACKOFF = 300_000;

interface StatsReading {
  id: string;
  stats: Docker.ContainerStats;
  sampledAt: Date;
  point?: CpuSample;
  previous?: CpuSample;
}

interface CpuHistory {
  latest: CpuSample;
  earlier?: CpuSample;
  inspectionDisabledUntil?: number;
}

interface CpuSample {
  at: number;
  read: number;
  total: number;
  system: number;
  cores: number;
}

function cpuSample(id: string, stats: Docker.ContainerStats): CpuSample | undefined {
  const read = Date.parse(stats.read);
  const total = numberAt(stats.cpu_stats?.cpu_usage, 'total_usage');
  const system = numberAt(stats.cpu_stats, 'system_cpu_usage');
  const cores = numberAt(stats.cpu_stats, 'online_cpus');
  if (
    stats.id !== id ||
    !(read > 0) ||
    total === null ||
    total < 0 ||
    system === null ||
    system <= 0 ||
    cores === null ||
    cores <= 0 ||
    !Number.isInteger(cores)
  )
    return;
  return { at: performance.now(), read, total, system, cores };
}

function inSamplingInterval(ms: number) {
  return ms >= 1000 && ms <= MAX_CPU_INTERVAL;
}

// A missing previous counter on a cold read is unknown. Only an
// unchanged total across a valid interval establishes an idle CPU.
function cpuPercentFrom(stats: Docker.ContainerStats, previous?: CpuSample): number | null {
  const total = numberAt(stats.cpu_stats?.cpu_usage, 'total_usage');
  const system = numberAt(stats.cpu_stats, 'system_cpu_usage');
  const priorTotal = previous?.total ?? numberAt(stats.precpu_stats?.cpu_usage, 'total_usage');
  const priorSystem = previous?.system ?? numberAt(stats.precpu_stats, 'system_cpu_usage');
  const cores =
    numberAt(stats.cpu_stats, 'online_cpus') ?? stats.cpu_stats?.cpu_usage?.percpu_usage?.length;
  if (
    total === null ||
    priorTotal === null ||
    priorTotal < 0 ||
    total < priorTotal ||
    system === null ||
    priorSystem === null ||
    priorSystem <= 0 ||
    system <= priorSystem ||
    !cores ||
    cores < 0 ||
    !Number.isInteger(cores)
  )
    return null;
  return Number((((total - priorTotal) / (system - priorSystem)) * cores * 100).toFixed(2));
}

/**
 * Page cache counts toward `memory_stats.usage`, and a game server that has read its
 * world off disk will show as pinned at its limit if it is not subtracted. cgroup v2
 * names it `inactive_file`; v1 reports `total_inactive_file` (and `cache` on older
 * kernels), so all three are tried in the order Docker's own CLI uses.
 */
function memoryBytesFrom(stats: Docker.ContainerStats): number {
  const usage = numberAt(stats.memory_stats, 'usage') ?? 0;
  const detail: unknown = stats.memory_stats.stats;
  const cache =
    numberAt(detail, 'total_inactive_file') ??
    numberAt(detail, 'inactive_file') ??
    numberAt(detail, 'cache') ??
    0;
  return Math.max(0, usage - cache);
}

function blkioBytesFrom(stats: Docker.ContainerStats, operation: 'read' | 'write'): number {
  const entries = stats.blkio_stats?.io_service_bytes_recursive;
  if (!Array.isArray(entries)) return 0;
  let total = 0;
  for (const entry of entries) {
    if (typeof entry?.op === 'string' && entry.op.toLowerCase() === operation) {
      total += typeof entry.value === 'number' ? entry.value : 0;
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

function validDestination(target: string): boolean {
  return (
    path.posix.isAbsolute(target) &&
    target !== '/' &&
    !target.endsWith('/') &&
    !target.includes(':') &&
    path.posix.normalize(target) === target
  );
}

// Only old Platter containers used the data bind as their working directory.
// The label identifies a destination, never a host path or proof of shared storage.
function gameBind(info: Docker.ContainerInspectInfo, expectedSource?: string) {
  const label = info.Config.Labels?.[DRIVER_LABELS.dataPath];
  const target = label === undefined ? info.Config.WorkingDir : label;
  const candidates = info.Mounts.filter((mount) => mount.Destination === target);
  const bind = candidates[0];
  if (
    !target ||
    !validDestination(target) ||
    candidates.length !== 1 ||
    bind?.Type !== 'bind' ||
    bind.RW === false ||
    (expectedSource !== undefined && bind.Source !== expectedSource)
  ) {
    throw invalidState(
      'The game container uses a different data directory. Check the server mounts before continuing.',
    );
  }
  if (info.Mounts.some((mount) => mount.Destination.startsWith(target + '/'))) {
    throw invalidState(
      'A nested Docker mount hides some game files from Platter. Stop the server and recover the mounted files into its data directory before replacing the container.',
    );
  }
  return bind;
}

function checkDataSpec(spec: ContainerSpec): void {
  if (
    !isId(spec.serverId, 'srv') ||
    spec.dataHostPath !== serverDataDir(spec.serverId) ||
    !validDestination(spec.dataPath)
  ) {
    throw invalidState('The container must use this server’s data directory.');
  }
}

// Read only explicit daemon capabilities. Missing keys are common on
// compatible APIs and do not by themselves indicate disabled controls.
function resourceWarnings(info: unknown): NodeResourceWarning[] {
  if (!info || typeof info !== 'object') return [];
  const data = info as Record<string, unknown>;
  if (data['OSType'] === 'windows') return [];
  if (data['CgroupDriver'] === 'none') return ['cgroups_disabled'];
  const warnings: NodeResourceWarning[] = [];
  if (data['MemoryLimit'] === false) warnings.push('memory_limit_unsupported');
  if (data['CpuCfsQuota'] === false) warnings.push('cpu_quota_unsupported');
  return warnings;
}

// dockerode forwards these options to the HTTP request. Its ambient
// types only describe the no-argument overloads for version and info.
type ProbeEngine = Docker & {
  version(options: { abortSignal: AbortSignal }): Promise<{ Version: string }>;
  info(options: { abortSignal: AbortSignal }): Promise<unknown>;
};
const sharedInfo = sharedSnapshot<unknown>(HEALTH_TIMEOUT_MS);

export class DockerDriver implements OrchestrationDriver {
  readonly kind = 'docker' as const;
  readonly nodeId: string;

  private readonly docker: Docker;
  private accounting?: { supported: boolean; until: number };
  // Hold the physical slot until dockerode settles, including after a
  // cancellation. A reconnect can queue behind the closing transport.
  private readonly infoProbe = workerPool(1, 1, 'The node is still answering a previous probe.');
  private readonly local: boolean;
  private readonly relayLifetime = new AbortController();
  /** serverId -> container id. Saves a list call per operation; refreshed on any 404. */
  private readonly idCache = new Map<string, string>();
  private cpuSamples = new Map<string, CpuHistory>();
  private singleReadDisabledUntil = 0;
  private readonly imagePulls = new ImagePulls();
  private readonly diskCommands = new Map<string, Promise<number>>();

  constructor(options: DockerDriverOptions) {
    const connection = parseDockerEndpoint(options.endpoint);
    this.nodeId = options.nodeId;
    this.docker = new Docker(connection);
    this.local = connection.socketPath !== undefined;
  }

  /** A TCP proxy can point at the local daemon. Transport cannot prove path identity. */
  private mountProof?: Promise<MountCheck>;

  private async probeDataMount(log?: FastifyBaseLogger): Promise<MountCheck> {
    const image = await this.resolveProbeImage();
    if (!image) {
      return {
        ok: true,
        skipped: true,
        reason: 'Set PLATTER_IMAGE to a local Platter image to check the data mount.',
      };
    }
    return verifyDataMount(this.docker as never, image, log);
  }

  async dataMountStatus(log?: FastifyBaseLogger): Promise<MountCheck> {
    if (!this.mountProof) {
      const proof = this.probeDataMount(log);
      this.mountProof = proof;
      const release = () => {
        if (this.mountProof === proof) this.mountProof = undefined;
      };
      // Only the worker can release this slot. A timed-out HTTP request
      // must not start a second container while Docker is copying the first.
      void proof.then((result) => {
        if (!result.ok || result.skipped) release();
      }, release);
    }
    try {
      const proof = this.mountProof;
      const result = await withTimeout(
        proof,
        3000,
        'Docker is still checking shared server storage.',
      );
      if (result.ok && !result.skipped && !(await sameMount(result.identity))) {
        if (this.mountProof === proof) this.mountProof = undefined;
        return {
          ok: false,
          skipped: false,
          reason: 'Server storage changed since Docker checked the data mount.',
          remedy: 'Check the data mount and retry to verify the shared directory.',
        };
      }
      return result;
    } catch (error) {
      return {
        ok: true,
        skipped: true,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** A successful probe on the primary node says nothing about a second daemon. */
  async assertDataMount(serverId?: string): Promise<void> {
    const result = await this.dataMountStatus();
    if (!result.ok) throw invalidState(result.reason + ' ' + result.remedy);
    if (result.skipped)
      throw invalidState(
        'Cannot verify that Docker shares the server files. Check the data mount and PLATTER_IMAGE, then retry.',
      );
    if (serverId) await this.assertReplaceable(serverId);
  }

  async assertReplaceable(serverId: string): Promise<void> {
    const info = await this.withContainer(serverId, 'inspect', (container) => container.inspect());
    if (!info) return; // A deferred install or an absent game still has a local data directory.
    gameBind(info, serverDataDir(serverId));
  }

  /**
   * An image the probe can run. Platter's own is the only one guaranteed to be present
   * locally, and pulling anything here would make a diagnostic depend on the network.
   *
   * `PLATTER_IMAGE` is what compose knows; when it is unset the daemon is asked what this
   * container was started from, which needs no configuration at all. If neither answers the
   * check is skipped with a reason rather than guessed at.
   */
  async resolveProbeImage(): Promise<string | null> {
    const configured = process.env['PLATTER_IMAGE']?.trim();
    if (configured !== undefined && configured.length > 0) return configured;

    try {
      // Docker sets the container's hostname to its short id unless told otherwise.
      const self = await withTimeout(
        this.docker.getContainer(hostname()).inspect(),
        HEALTH_TIMEOUT_MS,
        'Could not identify the Platter image in time.',
      );
      const image = (self as { Config?: { Image?: string } }).Config?.Image;
      return image !== undefined && image.length > 0 ? image : null;
    } catch {
      return null;
    }
  }

  // Without cgroups, Linux may give every container the *same ancestor*
  // usage. Never publish those readings. Share concurrent probes, retain
  // only this capability for one health interval and retry failures sooner.
  private async hostInfo(client?: AbortSignal) {
    return sharedInfo(this, 'info', client, async (abortSignal) => {
      const info = await withTimeout(
        this.infoProbe(() => (this.docker as ProbeEngine).info({ abortSignal }), abortSignal),
        HEALTH_TIMEOUT_MS,
        'The node did not answer in time.',
      );
      abortSignal.throwIfAborted();
      this.accounting = {
        supported: !resourceWarnings(info).includes('cgroups_disabled'),
        until: performance.now() + 30_000,
      };
      if (!this.accounting.supported) this.cpuSamples = new Map();
      return info;
    });
  }

  private async canMeasure(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.accounting && performance.now() < this.accounting.until)
      return this.accounting.supported;
    try {
      await this.hostInfo(signal);
    } catch {
      signal?.throwIfAborted();
      this.cpuSamples = new Map();
      this.accounting = { supported: false, until: performance.now() + 5000 };
      return false;
    }
    return this.accounting?.supported === true;
  }

  async health(client?: AbortSignal): Promise<DriverHealth> {
    const engine = this.docker as ProbeEngine;
    const controller = new AbortController();
    const abortSignal = client ? AbortSignal.any([client, controller.signal]) : controller.signal;
    try {
      abortSignal.throwIfAborted();
      const version = await withTimeout(
        engine.version({ abortSignal }),
        HEALTH_TIMEOUT_MS,
        'The node did not answer in time.',
      );
      abortSignal.throwIfAborted();
      const info = await this.hostInfo(abortSignal);
      const memoryBytes = numberAt(info, 'MemTotal');
      return {
        reachable: true,
        version: version.Version,
        cpuCores: numberAt(info, 'NCPU'),
        memoryTotalMb: memoryBytes === null ? null : Math.round(memoryBytes / MIB),
        containersRunning: numberAt(info, 'ContainersRunning'),
        resourceWarnings: resourceWarnings(info),
        error: null,
      };
    } catch (error) {
      // Contractually total: an unreachable node is a value the poller stores, not an
      // exception that stops it polling the rest.
      return {
        reachable: false,
        version: null,
        cpuCores: null,
        memoryTotalMb: null,
        containersRunning: null,
        error: this.wrap(error, 'health').message,
      };
    } finally {
      controller.abort();
    }
  }

  async pullImage(image: string, onProgress?: (progress: PullProgress) => void): Promise<void> {
    if (image === config.cs2ImageId) return inspectCs2Image(this.docker, image);
    try {
      await this.imagePulls.pull(this.docker, image, onProgress);
    } catch (error) {
      throw this.wrap(error, 'pull');
    }
  }

  async create(spec: ContainerSpec): Promise<string> {
    /*
     * Fetch the image first when it is not already here.
     *
     * Only the install path used to pull, and it pulled the blueprint's default. A server
     * whose image depends on one of its own variables — the Java runtime is the live example
     * — could therefore be created with an image nobody had fetched, and simply never start
     * again: every attempt failed on a 404 from the daemon, with nothing offering to fix it.
     *
     * Pulling here rather than in each caller means the driver is responsible for the image
     * its containers need, which is the only place that can be true for all of them. The
     * inspect keeps the common case offline-safe: an image already present is never
     * re-fetched, so a start does not depend on a registry being reachable.
     */
    checkDataSpec(spec);
    if (checkCs2Spec(spec, this.nodeId)) await inspectCs2Image(this.docker, spec.image);
    else await this.ensureImage(spec.image);

    try {
      const container = await this.docker.createContainer(this.createOptions(spec));
      this.idCache.set(spec.serverId, container.id);
      return container.id;
    } catch (error) {
      if (statusOf(error) === 409) {
        throw new PlatterError('conflict', 'A container for this server already exists.');
      }
      throw this.wrap(error, 'create');
    }
  }

  /** Pulls `image` only if the daemon does not already have it. */
  private async ensureImage(image: string): Promise<void> {
    try {
      await this.docker.getImage(image).inspect();
      return;
    } catch (error) {
      if (statusOf(error) !== 404) throw this.wrap(error, 'inspect image');
    }
    await this.pullImage(image);
  }

  async recreate(spec: ContainerSpec): Promise<string> {
    checkDataSpec(spec);
    // Refuse a missing or incompatible local build before touching the
    // installed container. Creation checks again in case of an image prune.
    if (checkCs2Spec(spec, this.nodeId)) await inspectCs2Image(this.docker, spec.image);
    // Recheck the actual container being removed. An image-declared nested
    // volume can hide the only copy of a world from the host data directory.
    await this.withContainer(spec.serverId, 'replace', async (container) => {
      gameBind(await container.inspect(), spec.dataHostPath);
      // A process started outside Platter can race any earlier state check.
      // Let the daemon arbitrate, with no retry that could kill a live game.
      try {
        await container.remove({ force: false, v: false });
      } catch (error) {
        if (statusOf(error) === 409) {
          throw invalidState('The container is busy. Wait for it to stop before replacing it.');
        }
        throw error;
      }
    });
    this.idCache.delete(spec.serverId);
    return this.create(spec);
  }

  async start(serverId: string): Promise<void> {
    const started = await this.withContainer(serverId, 'start', async (container) => {
      try {
        gameBind(await container.inspect(), serverDataDir(serverId));
        await container.start();
      } catch (error) {
        // 304 is Docker's "already running", which is success for an idempotent start.
        if (statusOf(error) !== 304) throw error;
      }
      return true;
    });
    if (started === null) throw new PlatterError('not_found', 'That container no longer exists.');
  }

  async stop(serverId: string, options: { signal: string; timeoutSeconds: number }): Promise<void> {
    await this.withContainer(serverId, 'stop', async (container) => {
      try {
        await container.stop({ signal: options.signal, t: Math.max(0, options.timeoutSeconds) });
      } catch (error) {
        if (statusOf(error) !== 304) throw error;
      }
    });
  }

  async kill(serverId: string): Promise<void> {
    await this.withContainer(serverId, 'kill', async (container) => {
      try {
        await container.kill();
      } catch (error) {
        // 409 here means "not running", which the interface defines as success.
        if (statusOf(error) !== 409) throw error;
      }
    });
  }

  async remove(serverId: string, options: { removeVolume?: boolean } = {}): Promise<void> {
    await this.withContainer(serverId, 'remove', async (container) => {
      gameBind(await container.inspect(), serverDataDir(serverId));
      await container.remove({ force: true, v: options.removeVolume === true });
    });
    this.idCache.delete(serverId);
  }

  async inspect(serverId: string, signal?: AbortSignal): Promise<ContainerState> {
    const info = await this.withContainer(
      serverId,
      'inspect',
      (container) => (signal ? container.inspect({ abortSignal: signal }) : container.inspect()),
      signal,
    );
    if (!info) {
      return {
        exists: false,
        id: null,
        running: false,
        state: 'absent',
        exitCode: null,
        startedAt: null,
        finishedAt: null,
        restarting: false,
        oomKilled: false,
      };
    }

    const zeroTime = '0001-01-01T00:00:00Z';
    // itzg's mc-health also exits 0 when disabled or auto-paused. Docker can
    // keep a healthy status after one failed ping. Only trust the latest
    // successful mc-monitor response, and keep its raw output inside the driver.
    const health = info.State.Health;
    const probe = health?.Log?.at(-1);
    const minecraftResponding =
      info.State.Status === 'running' &&
      health?.Status === 'healthy' &&
      probe?.ExitCode === 0 &&
      /:\d+ : (?:version=.* )?online=\d+ max=\d+ motd=/.test(probe.Output);
    // The pinned image uses pipefail, curl and jq -e on the API's
    // HealthCheck response. Its exit status is authoritative, not stdout.
    let satisfactoryHealth: ContainerState['satisfactoryHealth'];
    if (info.Config?.Labels?.[DRIVER_LABELS.blueprint] === 'satisfactory') {
      const test = info.Config.Healthcheck?.Test;
      const apiCheck =
        (test?.length === 2 &&
          test[0] === 'CMD-SHELL' &&
          test[1]?.trim() === 'bash /home/steam/healthcheck.sh') ||
        (test?.length === 3 &&
          test[0] === 'CMD' &&
          test[1] === 'bash' &&
          test[2] === '/home/steam/healthcheck.sh');
      if (!apiCheck) satisfactoryHealth = 'unavailable';
      else if (
        info.State.Running &&
        info.State.Status === 'running' &&
        !info.State.Restarting &&
        health?.Status === 'healthy' &&
        probe?.ExitCode === 0
      )
        satisfactoryHealth = 'ready';
      else satisfactoryHealth = 'pending';
    }
    return {
      exists: true,
      id: info.Id,
      ...(satisfactoryHealth && { satisfactoryHealth }),
      running: info.State.Running,
      ...(minecraftResponding ? { minecraftResponding: true } : {}),
      ...(minecraftResponding &&
        probe?.Start &&
        Date.parse(probe.Start) > Date.parse(info.State.StartedAt) && {
          minecraftProbeSinceBoot: true as const,
        }),
      state: info.State.Status,
      // Docker keeps the last exit code forever; it is only meaningful once stopped.
      exitCode: info.State.Running ? null : info.State.ExitCode,
      startedAt: info.State.StartedAt === zeroTime ? null : info.State.StartedAt,
      finishedAt: info.State.FinishedAt === zeroTime ? null : info.State.FinishedAt,
      restarting: info.State.Restarting,
      oomKilled: info.State.OOMKilled,
    };
  }

  // Only the registry's background poll may revisit failed launches.
  retryRconCleanup(reachable: boolean): void {
    if (this.local) void retryRelayCleanup(this.docker, reachable);
  }

  /** Neither an open attachment nor a previously captured connector may outlive its driver. */
  retireRcon(): void {
    this.relayLifetime.abort();
    if (this.local) stopRelayCleanup(this.docker);
  }

  async openRcon(serverId: string, containerId: string, signal: AbortSignal): Promise<Duplex> {
    if (!this.local) throw invalidState('A private RCON connection needs a local Docker socket.');
    return openRconRelay(
      this.docker,
      this.nodeId,
      serverId,
      containerId,
      AbortSignal.any([signal, this.relayLifetime.signal]),
    );
  }

  private async readUsage(id: string, allowPartialCpu: boolean, signal?: AbortSignal) {
    const read = async (mode: 'single' | 'full'): Promise<StatsReading | null> => {
      const stats = await sampleDocker(this.docker, id, mode, signal);
      signal?.throwIfAborted();
      if (
        (stats.id && stats.id !== id) ||
        (numberAt(stats.memory_stats, 'limit') ?? 0) <= 0 ||
        (numberAt(stats.memory_stats, 'usage') ?? -1) < 0
      )
        return null;
      return { id, stats, sampledAt: new Date(), point: cpuSample(id, stats) };
    };
    const history = this.cpuSamples.get(id);
    const now = performance.now();
    // An interactive poll can finish just before the periodic collector. A
    // previous eligible counter avoids a cold read in the same second.
    const previous = history && now - history.latest.at < 1000 ? history.earlier : history?.latest;
    const warm =
      history &&
      previous &&
      now >= (history.inspectionDisabledUntil ?? 0) &&
      inSamplingInterval(now - previous.at);
    if (now < this.singleReadDisabledUntil || (!warm && !allowPartialCpu)) return read('full');
    let result: StatsReading | null;
    try {
      result = await read('single');
    } catch (error) {
      signal?.throwIfAborted();
      if (![400, 403, 501].includes(statusOf(error) ?? 0)) throw error;
      this.singleReadDisabledUntil = performance.now() + SINGLE_READ_BACKOFF;
      return read('full');
    }
    if (!result) return null;
    if (!result.stats.id || cpuPercentFrom(result.stats) !== null) {
      // Legacy engines can omit identity or ignore one-shot and supply a pair.
      this.singleReadDisabledUntil = performance.now() + SINGLE_READ_BACKOFF;
      return result;
    }
    const point = result.point;
    if (
      warm &&
      point &&
      inSamplingInterval(point.at - previous.at) &&
      inSamplingInterval(point.read - previous.read) &&
      point.system > previous.system &&
      point.total >= previous.total &&
      point.cores === previous.cores
    ) {
      // A restart retains the container id. Check after reading so both
      // counters belong to this boot even if the new total is larger.
      // This optional second request must not consume an entire fleet
      // deadline and discard a valid memory snapshot.
      const check = new AbortController();
      // Allow a similar round trip to the stats request on remote nodes.
      const budget = Math.min(1250, BOOT_CHECK_MARGIN_MS + point.at - now);
      const timer = setTimeout(() => check.abort(), budget);
      try {
        const { Id, State } = await sampleDocker(
          this.docker,
          id,
          'boot',
          signal ? AbortSignal.any([signal, check.signal]) : check.signal,
        );
        signal?.throwIfAborted();
        if (Id !== id || !State.Running || State.Restarting || State.Status !== 'running')
          return null;
        const started = Date.parse(State.StartedAt);
        if (started > 0 && started < previous.read) return { ...result, previous };
      } catch (error) {
        signal?.throwIfAborted();
        // Oversized or restricted inspection. Keep 404s on the driver's
        // normal physical container rediscovery path.
        const code = statusOf(error);
        const incompatible =
          error instanceof InspectionTooLarge || [400, 403, 501].includes(code ?? 0);
        const transport = failure(error).code;
        const interrupted =
          check.signal.aborted ||
          (code ?? 0) >= 500 ||
          transport === 'ERR_STREAM_PREMATURE_CLOSE' ||
          (transport !== undefined && UNREACHABLE_CODES.has(transport));
        if (code === 404 || (!incompatible && !interrupted)) throw error;
        // One large configuration should never slow down the rest of a fleet.
        history.inspectionDisabledUntil =
          performance.now() + (incompatible ? SINGLE_READ_BACKOFF : 30_000);
      } finally {
        clearTimeout(timer);
      }
    }
    return allowPartialCpu ? result : read('full');
  }

  async usage(
    serverId: string,
    signal?: AbortSignal,
    options?: { allowPartialCpu?: boolean },
  ): Promise<ContainerUsage | null> {
    if (!(await this.canMeasure(signal))) return null;
    // Replacing this map invalidates even in-flight samples if accounting
    // temporarily disappears and then returns before the request finishes.
    const samples = this.cpuSamples;
    const result = await this.withContainer(
      serverId,
      'stats',
      (container) => this.readUsage(container.id, options?.allowPartialCpu === true, signal),
      signal,
    );
    signal?.throwIfAborted();
    // A newer health check or container replacement can invalidate a read.
    if (
      !result ||
      !this.accounting?.supported ||
      samples !== this.cpuSamples ||
      this.idCache.get(serverId) !== result.id
    )
      return null;
    const { stats, id, point, previous, sampledAt } = result;
    if (point) {
      const history = samples.get(id);
      const latest = history?.latest;
      // Concurrent interactive and scheduled reads can complete out of order.
      const now = performance.now();
      if (
        now - point.at > MAX_CPU_INTERVAL ||
        (latest && point.read < latest.read && now - latest.at <= MAX_CPU_INTERVAL)
      )
        return null;
      // Retain active entries under pressure. Replacing a fresh entry on
      // every miss would flush the entire cache on a large ordered scan.
      if (!history && samples.size >= MAX_CPU_SAMPLES) {
        const oldest = samples.entries().next().value!;
        if (now - oldest[1].latest.at > MAX_CPU_INTERVAL) samples.delete(oldest[0]);
      }
      if (history || samples.size < MAX_CPU_SAMPLES) {
        const earlier = history?.earlier;
        const retain =
          earlier &&
          latest &&
          point.at - latest.at < 1000 &&
          point.at - earlier.at <= MAX_CPU_INTERVAL;
        samples.delete(id);
        samples.set(id, {
          latest: point,
          earlier: retain ? earlier : latest,
          inspectionDisabledUntil: history?.inspectionDisabledUntil,
        });
      }
    }

    let rx = 0;
    let tx = 0;
    for (const network of Object.values(stats.networks ?? {})) {
      rx += numberAt(network, 'rx_bytes') ?? 0;
      tx += numberAt(network, 'tx_bytes') ?? 0;
    }

    return {
      cpuPercent: cpuPercentFrom(stats, previous),
      memoryBytes: memoryBytesFrom(stats),
      memoryLimitBytes: numberAt(stats.memory_stats, 'limit') ?? 0,
      networkRxBytes: rx,
      networkTxBytes: tx,
      blockReadBytes: blkioBytesFrom(stats, 'read'),
      blockWriteBytes: blkioBytesFrom(stats, 'write'),
      pids: numberAt(stats.pids_stats, 'current') ?? 0,
      sampledAt,
    };
  }

  streamLogs(serverId: string, options: LogStreamOptions = {}): AsyncIterable<DriverLogLine> {
    return this.iterateLogs(serverId, options);
  }

  async writeStdin(serverId: string, line: string): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    // This also covers container discovery. A delayed lookup or attach must
    // never deliver a stale save-off command after a backup has unwound.
    const send = this.withContainer(
      serverId,
      'attach',
      async (container) => {
        signal.throwIfAborted();
        const stream = await container.attach({
          stream: true,
          stdin: true,
          hijack: true,
          abortSignal: signal,
        });
        const disconnect = () => {
          if (stream instanceof Duplex) stream.destroy();
          else stream.end();
        };
        if (signal.aborted) {
          disconnect();
          return false;
        }
        signal.addEventListener('abort', disconnect, { once: true });
        try {
          const payload = line.endsWith('\n') ? line : `${line}\n`;
          await new Promise<void>((resolve, reject) => {
            // Socket errors may be emitted after the write callback.
            stream.once('error', reject);
            stream.write(payload, (error) => {
              if (error) reject(error);
              else resolve();
            });
          });
          return true;
        } finally {
          signal.removeEventListener('abort', disconnect);
          // StdinOnce is false, so detaching leaves the game console open.
          if (!signal.aborted) {
            if (stream instanceof Socket) stream.destroySoon();
            else stream.end();
          }
        }
      },
      signal,
    );
    try {
      const written = await withTimeout(
        send,
        CONSOLE_TIMEOUT_MS,
        'The game console did not respond in time.',
      );
      if (written === null) throw new PlatterError('not_found', 'That container no longer exists.');
    } catch (error) {
      controller.abort();
      throw error;
    }
  }

  async exec(
    serverId: string,
    command: string[],
    options: { timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const controller = new AbortController();
    const { signal } = controller;
    const run = async () => {
      // Only discovery and exec creation may retry a stale container ID.
      // A missing exit status must never replay an already issued command.
      const handle = await this.withContainer(
        serverId,
        'exec',
        (container) =>
          container.exec({
            Cmd: command,
            AttachStdout: true,
            AttachStderr: true,
            Tty: false,
            abortSignal: signal,
          }),
        signal,
      );
      if (!handle) throw new PlatterError('not_found', 'That container no longer exists.');
      signal.throwIfAborted();
      const stream = await handle.start({ hijack: true, stdin: false, abortSignal: signal });
      // HTTP requests honor abortSignal. A hijacked socket needs an explicit close.
      const disconnect = (): void => {
        stream.destroy();
      };
      signal.addEventListener('abort', disconnect, { once: true });
      try {
        signal.throwIfAborted();
        const output = await collectExecOutput(stream as AsyncIterable<Buffer>);
        signal.throwIfAborted();
        const info = await handle.inspect({ abortSignal: signal });
        if (info.Running || info.ExitCode === null || info.ExitCode === undefined)
          throw new PlatterError('driver_error', 'Docker did not report a command exit status.');
        return { exitCode: info.ExitCode, ...output };
      } finally {
        signal.removeEventListener('abort', disconnect);
        stream.destroy();
      }
    };
    try {
      return await withTimeout(
        run(),
        options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        'The command took too long to finish.',
      );
    } catch (error) {
      controller.abort();
      if (statusOf(error) === 404)
        throw new PlatterError(
          'driver_error',
          'Docker lost the command. Its exit status is unknown.',
        );
      throw this.wrap(error, 'exec');
    }
  }

  async diskUsage(
    serverId: string,
    signal?: AbortSignal,
    options?: { passive?: boolean },
  ): Promise<number> {
    if (!isId(serverId, 'srv')) throw new PlatterError('not_found', 'Unknown server.');
    const info = await this.withContainer(
      serverId,
      'inspect',
      (container) => (signal ? container.inspect({ abortSignal: signal }) : container.inspect()),
      signal,
    );
    signal?.throwIfAborted();
    // A diagnostic must not launch containers or execute game commands.
    if (options?.passive && !this.mountProof)
      throw invalidState('Shared storage has not been verified.');
    const root = serverDataDir(serverId);
    if (!info) {
      // The container may have been removed with its files kept intact. With
      // no bind to inspect, require an independent proof of shared storage.
      await this.assertDataMount();
      signal?.throwIfAborted();
      return measureDiskUsage(root);
    }
    const bind = gameBind(info);
    if (bind.Source === root) {
      // A Unix socket can proxy another daemon and a TCP proxy can be
      // local. Only a matching marker proves both see the same files.
      if (this.local || info.State?.Running === false || this.mountProof) {
        const proof = await this.dataMountStatus();
        signal?.throwIfAborted();
        if (proof.ok && !proof.skipped) return measureDiskUsage(root);
      }
    }
    if (options?.passive) throw invalidState('No verified local game files are available.');
    if (info.State?.Running === false)
      throw invalidState('Cannot measure files on a stopped game without verified shared storage.');
    const target = bind.Destination;
    // Slow remote du processes can outlive a live snapshot. Share a running
    // command across polls and keep the number pending on each node bounded.
    const current = this.diskCommands.get(serverId);
    if (current) return current;
    if (this.diskCommands.size >= 4)
      throw new PlatterError('rate_limited', 'The node is already measuring other game files.');
    const job = this.remoteDiskUsage(serverId, target);
    this.diskCommands.set(serverId, job);
    try {
      return await job;
    } finally {
      this.diskCommands.delete(serverId);
    }
  }

  private async remoteDiskUsage(serverId: string, target: string): Promise<number> {
    const result = await this.exec(serverId, ['du', '-sb', target], { timeoutMs: 60_000 });
    const field = result.stdout.trim().split(/\s+/)[0] ?? '';
    const bytes = /^\d+$/.test(field) ? Number(field) : NaN;
    if (result.exitCode !== 0 || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new PlatterError('driver_error', 'The node could not measure that disk usage.');
    }
    return bytes;
  }

  async archivePath(serverId: string, target: string): Promise<Readable> {
    const stream = await this.withContainer(serverId, 'archive', async (container) =>
      container.getArchive({ path: target }),
    );
    if (!stream) throw new PlatterError('not_found', 'That container no longer exists.');
    return stream instanceof Readable ? stream : Readable.from(stream);
  }

  async listOrphans(): Promise<Array<{ serverId: string; containerId: string }>> {
    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: {
          label: [`${DRIVER_LABELS.managed}=true`, `${DRIVER_LABELS.nodeId}=${this.nodeId}`],
        },
      });
      // The driver has no view of the database, so this is every container it manages;
      // `reconcile()` subtracts the ones Platter still has a server row for.
      const found: Array<{ serverId: string; containerId: string }> = [];
      for (const container of containers) {
        const serverId = container.Labels[DRIVER_LABELS.serverId];
        if (serverId) found.push({ serverId, containerId: container.Id });
      }
      return found;
    } catch (error) {
      throw this.wrap(error, 'list');
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private createOptions(spec: ContainerSpec): Docker.ContainerCreateOptions {
    const exposed: Record<string, Record<string, never>> = {};
    const bindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    for (const port of spec.ports) {
      const key = `${port.containerPort}/${port.protocol}`;
      exposed[key] = {};
      const existing = bindings[key] ?? [];
      existing.push({ HostIp: port.hostIp, HostPort: String(port.hostPort) });
      bindings[key] = existing;
    }

    const memory = Math.max(0, Math.round(spec.limits.memoryMb)) * MIB;
    const cpuCores = spec.limits.cpuCores;

    return {
      name: containerNameFor(spec.serverId, slugify(spec.name)),
      Image: spec.image,
      Cmd: spec.command && spec.command.length > 0 ? spec.command : undefined,
      Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
      Labels: {
        ...spec.labels,
        [DRIVER_LABELS.managed]: 'true',
        [DRIVER_LABELS.serverId]: spec.serverId,
        [DRIVER_LABELS.serverName]: spec.name,
        [DRIVER_LABELS.nodeId]: this.nodeId,
        [DRIVER_LABELS.dataPath]: spec.dataPath,
      },
      Tty: false,
      OpenStdin: spec.interactive,
      AttachStdin: spec.interactive,
      // Deliberately false: `StdinOnce` closes the container's stdin the first time a
      // client detaches, which would make the second console command disappear into a
      // closed pipe. Each `writeStdin` attaches and detaches.
      StdinOnce: false,
      ExposedPorts: exposed,
      // Preserve image WORKDIR: some entrypoints invoke relative launchers.
      HostConfig: {
        // A short-form bind would create a missing source on the daemon's
        // host, potentially booting a new world after a storage outage.
        Mounts: [
          { Type: 'bind', Source: spec.dataHostPath, Target: spec.dataPath, ReadOnly: false },
        ],
        PortBindings: bindings,
        Memory: memory,
        // Docker's `MemorySwap` is memory *plus* swap, not swap on its own: passing the
        // swap allowance alone would silently shrink the memory limit. -1 is unlimited,
        // and equal-to-memory is how you disable swap entirely.
        MemorySwap:
          spec.limits.swapMb < 0 ? -1 : memory + Math.max(0, Math.round(spec.limits.swapMb)) * MIB,
        NanoCpus: cpuCores > 0 ? Math.max(MIN_NANO_CPUS, Math.round(cpuCores * NANO)) : 0,
        BlkioWeight: clamp(spec.limits.ioWeight, 10, 1000),
        PidsLimit: spec.limits.pidsLimit > 0 ? spec.limits.pidsLimit : DEFAULT_PIDS_LIMIT,
        // Platter supervises restarts itself, with a crash-loop cutoff. Docker's own
        // policy would fight that and hide crashes from the audit trail.
        RestartPolicy: { Name: 'no' },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '16m', 'max-file': '3' } },
      },
    };
  }

  private async resolveId(
    serverId: string,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!refresh) {
      const cached = this.idCache.get(serverId);
      if (cached) return cached;
    }
    try {
      const containers = await this.docker.listContainers({
        all: true,
        ...(signal && { abortSignal: signal }),
        filters: {
          label: [
            `${DRIVER_LABELS.serverId}=${serverId}`,
            `${DRIVER_LABELS.nodeId}=${this.nodeId}`,
          ],
        },
      });
      signal?.throwIfAborted();
      const found = containers[0];
      if (!found) {
        this.idCache.delete(serverId);
        return null;
      }
      this.idCache.set(serverId, found.Id);
      return found.Id;
    } catch (error) {
      throw this.wrap(error, 'lookup');
    }
  }

  /** Resolves the container and runs `fn`, or answers null when it does not exist. */
  private async withContainer<T>(
    serverId: string,
    action: string,
    fn: (container: Docker.Container) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      signal?.throwIfAborted();
      const id = await this.resolveId(serverId, attempt === 1, signal);
      signal?.throwIfAborted();
      if (!id) return null;
      try {
        return await fn(this.docker.getContainer(id));
      } catch (error) {
        if (statusOf(error) !== 404) throw this.wrap(error, action);
        // A cached id outlives its container whenever something else recreated it; one
        // forced re-resolve separates "stale cache" from "really gone".
        this.idCache.delete(serverId);
      }
    }
    return null;
  }

  private async *iterateLogs(
    serverId: string,
    options: LogStreamOptions,
  ): AsyncGenerator<DriverLogLine> {
    const { signal } = options;
    if (signal?.aborted) return;
    try {
      const id = await this.resolveId(serverId, false, signal);
      if (!id) throw new PlatterError('not_found', 'That container no longer exists.');
      const container = this.docker.getContainer(id);
      const info = await container.inspect(signal ? { abortSignal: signal } : {});
      const boot =
        info.Id === id &&
        info.State?.Running &&
        info.State.Status === 'running' &&
        info.Config.Labels?.[DRIVER_LABELS.blueprint] === 'minecraft-java' &&
        Date.parse(info.State.StartedAt) > 0
          ? { id, startedAt: info.State.StartedAt }
          : undefined;
      const decoder = new LogDecoder(info.Config.Tty === true, boot);

      // dockerode's container.logs({ follow: false }) collects the entire
      // response before returning it. The same modem supports streaming
      // both responses, including a finite replay of very long log lines.
      const readable = await new Promise<Readable>((resolve, reject) => {
        this.docker.modem.dial(
          {
            path: `/containers/${encodeURIComponent(id)}/logs?`,
            method: 'GET',
            isStream: true,
            ...(signal && { abortSignal: signal }),
            options: {
              stdout: true,
              stderr: true,
              timestamps: true,
              follow: options.follow !== false,
              // A reconnect requests everything since its cursor. Docker's
              // default tail otherwise loses output during busy intervals.
              tail: options.tail ?? (options.since ? 'all' : 100),
              ...(options.since && { since: Math.floor(options.since.getTime() / 1000) }),
            },
            statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
          },
          (error, response) => {
            if (error) reject(error);
            else if (response instanceof Readable) resolve(response);
            else reject(new Error('Docker did not provide a log stream.'));
          },
        );
      });
      try {
        if (signal?.aborted) return;
        for await (const chunk of readable as AsyncIterable<Buffer>) {
          for (const line of decoder.push(chunk)) {
            if (signal?.aborted) return;
            yield line;
          }
        }
        if (!signal?.aborted) yield* decoder.flush();
      } finally {
        readable.destroy();
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (statusOf(error) === 404) this.idCache.delete(serverId);
      throw this.wrap(error, 'logs');
    }
  }

  /**
   * Every failure crossing this boundary is a `PlatterError`. Dockerode's own errors
   * carry daemon internals in their message, so only the shape of the failure is
   * translated and the original is kept as `cause` for the log.
   */
  private wrap(error: unknown, action: string): PlatterError {
    if (error instanceof PlatterError) return error;

    const { code } = failure(error);
    if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) {
      return new PlatterError('node_unreachable', 'The host node is not responding.', {
        cause: error,
        retryable: true,
      });
    }

    const status = statusOf(error);
    if (status === 404) {
      /*
       * The daemon answers 404 for a missing container and for a missing image alike, and
       * reporting the second as the first sends the reader looking for a container that was
       * never supposed to exist yet. Seen for real: selecting a Java version Platter had not
       * pulled produced "That container no longer exists." on a create, which is true of
       * nothing and explains nothing.
       */
      const detail = failure(error).message ?? '';
      if (/no such image|not found: manifest|manifest unknown|pull access denied/i.test(detail)) {
        return new PlatterError(
          'not_found',
          `The image this server needs is not on this node: ${detail.trim()}`,
          { cause: error },
        );
      }
      return new PlatterError('not_found', 'That container no longer exists.', { cause: error });
    }
    if (status === 409) {
      return new PlatterError(
        'conflict',
        'The container runtime refused: it conflicts with something that already exists.',
        {
          cause: error,
        },
      );
    }
    return new PlatterError(
      'driver_error',
      `The container runtime rejected the ${action} request.`,
      {
        cause: error,
        retryable: true,
      },
    );
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, Math.round(value)));
}

/** Container names accept `[a-zA-Z0-9][a-zA-Z0-9_.-]*` and nothing else. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug.length > 0 ? slug : 'server';
}
