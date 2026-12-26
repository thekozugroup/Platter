import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Duplex, Readable } from 'node:stream';
import type Docker from 'dockerode';
import { PlatterError } from '@platter/shared';
import { Deferred } from '../lib/async.js';
import { isId } from '../lib/ids.js';
import { DRIVER_LABELS } from './driver.js';
import { relayImage } from './relay-image.js';

const ID = /^[0-9a-f]{64}$/;
const TOKEN = 'sh.platter.rcon-relay';
const READY = Buffer.from('PLATTER-RCON/1\n');
const MAX_FRAME = 1024 * 1024;
let opening = 0;
let sessions = 0;

// Never retain Docker errors. An inspection may include server settings.
function unavailable() {
  return new PlatterError('service_unavailable', 'The private RCON connection is unavailable.');
}

function running(info: Docker.ContainerInspectInfo) {
  return (
    info.State.Running &&
    info.State.Status === 'running' &&
    !info.State.Restarting &&
    !info.State.Paused
  );
}

async function verifyPanel(docker: Docker, signal: AbortSignal): Promise<string> {
  const prefix = hostname();
  if (!/^[0-9a-f]{12}$/.test(prefix) || (process.env.HOSTNAME && process.env.HOSTNAME !== prefix))
    throw unavailable();
  const self = await docker.getContainer(prefix).inspect({ abortSignal: signal });
  // Check that this local socket belongs to the engine running this panel.
  if (
    !ID.test(self.Id) ||
    !self.Id.startsWith(prefix) ||
    self.Config.Hostname !== prefix ||
    !running(self) ||
    !/^sha256:[0-9a-f]{64}$/.test(self.Image) ||
    self.Config.Labels?.[DRIVER_LABELS.managed] === 'true'
  )
    throw unavailable();
  return self.Id;
}

async function gameBoot(
  game: Docker.Container,
  nodeId: string,
  serverId: string,
  id: string,
  signal: AbortSignal,
) {
  const info = await game.inspect({ abortSignal: signal });
  const labels = info.Config.Labels;
  if (
    info.Id !== id ||
    !running(info) ||
    !info.State.StartedAt ||
    !info.State.Pid ||
    labels?.[DRIVER_LABELS.managed] !== 'true' ||
    labels[DRIVER_LABELS.serverId] !== serverId ||
    labels[DRIVER_LABELS.nodeId] !== nodeId ||
    labels[DRIVER_LABELS.blueprint] !== 'minecraft-java' ||
    !['default', 'bridge', 'none'].includes(info.HostConfig.NetworkMode ?? '')
  )
    throw unavailable();
  return info.State.StartedAt + '/' + info.State.Pid;
}

function options(id: string, token: string): Docker.ContainerCreateOptions {
  return {
    name: 'platter-rcon-' + token,
    User: '1001:1001',
    Entrypoint: ['/app/target/release/platter-net'],
    Cmd: ['rcon'],
    Labels: { [TOKEN]: token },
    Healthcheck: { Test: ['NONE'] },
    Tty: false,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: true,
    OpenStdin: true,
    StdinOnce: true,
    HostConfig: {
      NetworkMode: 'container:' + id,
      AutoRemove: true,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      IpcMode: 'none',
      LogConfig: { Type: 'none', Config: {} },
      PidsLimit: 8,
      Memory: 16 * 1024 * 1024,
      NanoCpus: 200_000_000,
    },
    // A cold image may materialise long after the caller cancels. Give the
    // daemon a separate bounded deadline so we can reap that late result.
    abortSignal: AbortSignal.timeout(240_000),
  };
}

// A create may finish after its acknowledgement and the initial reap were
// both lost. Retain only our own launch identities, never a stream, Docker
// response, request, settings or credentials. Never discover targets by list.
type Launch = { panel: string; game: string; token: string; id?: string };
type Claim = Launch & { due: number; retries: number };
type Recovery = { queue: Claim[]; active?: AbortController };
const recovery = new WeakMap<Docker, Recovery>();
const retired = new WeakSet<Docker>();
const MIN_AGE = 5 * 60_000;
const RETRY_DELAYS = [MIN_AGE, 15 * 60_000, 60 * 60_000] as const;
let nextNotice = 0;
function warnCleanup() {
  if (Date.now() < nextNotice) return;
  nextNotice = Date.now() + 300_000;
  process.stderr.write(
    'Platter could not confirm private RCON cleanup. Inspect Docker containers labeled sh.platter.rcon-relay. Remove only confirmed old, never-started Platter helpers by full ID.\n',
  );
}

function defer(docker: Docker, launch: Launch) {
  const pending = recovery.get(docker) ?? { queue: [] };
  if (retired.has(docker) || pending.queue.length >= 16) return warnCleanup();
  pending.queue.push({ ...launch, due: Date.now() + MIN_AGE, retries: 0 });
  recovery.set(docker, pending);
}

export function stopRelayCleanup(docker: Docker): void {
  retired.add(docker);
  const pending = recovery.get(docker);
  if (!pending) return;
  recovery.delete(docker);
  pending.active?.abort();
  if (pending.queue.length) warnCleanup();
}

function owned(info: Docker.ContainerInspectInfo, launch: Launch) {
  return (
    ID.test(info.Id) &&
    info.Id !== launch.game &&
    info.Id !== launch.panel &&
    (!launch.id || info.Id === launch.id) &&
    info.Config.Labels?.[TOKEN] === launch.token
  );
}

// When Docker never acknowledged the create, the name is only a lookup
// hint. Nobody here started this helper. Refuse any sign of use or drift.
function unstarted(info: Docker.ContainerInspectInfo, launch: Launch) {
  const { Config: config, HostConfig: host, State: state } = info;
  return (
    owned(info, launch) &&
    info.Name === '/platter-rcon-' + launch.token &&
    relayImage.recognizes(info.Image) &&
    state.Status === 'created' &&
    state.Running === false &&
    state.Restarting === false &&
    state.Paused === false &&
    state.Pid === 0 &&
    state.StartedAt === '0001-01-01T00:00:00Z' &&
    config.Labels?.['sh.platter.component'] === 'private-rcon' &&
    !config.Labels[DRIVER_LABELS.managed] &&
    config.User === '1001:1001' &&
    config.Entrypoint?.length === 1 &&
    config.Entrypoint[0] === '/app/target/release/platter-net' &&
    config.Cmd?.length === 1 &&
    config.Cmd[0] === 'rcon' &&
    config.Tty === false &&
    host.NetworkMode === 'container:' + launch.game &&
    host.AutoRemove === true &&
    host.ReadonlyRootfs === true &&
    host.Privileged === false &&
    host.LogConfig?.Type === 'none' &&
    host.CapDrop?.includes('ALL') &&
    host.SecurityOpt?.some(
      (opt: string) => opt === 'no-new-privileges' || opt === 'no-new-privileges:true',
    ) &&
    info.Mounts.length === 0
  );
}

function missing(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404;
}

async function reap(docker: Docker, launch: Launch) {
  const abortSignal = AbortSignal.timeout(5000);
  try {
    const info = await docker
      .getContainer(launch.id ?? 'platter-rcon-' + launch.token)
      .inspect({ abortSignal });
    if (!owned(info, launch)) return;
    // Only our acknowledged helper can need stopping after an attach/start
    // failure. No force or volume deletion when recovering a lost create.
    const acknowledged = Boolean(launch.id);
    if (!acknowledged && !unstarted(info, launch)) return warnCleanup();
    launch.id = info.Id; // Pin the observed ID even if removal fails.
    await docker
      .getContainer(info.Id)
      .remove({ ...(acknowledged && { force: true }), abortSignal });
  } catch (error) {
    // AutoRemove often wins on a known helper. A missing name on an
    // unacknowledged create may mean the daemon is still creating it.
    if (!launch.id || !missing(error)) defer(docker, launch);
  }
}

// One due item per background poll. Calls from unrelated HTTP status
// requests never touch this queue. No timers or persistent credentials.
export async function retryRelayCleanup(docker: Docker, reachable: boolean): Promise<void> {
  const pending = recovery.get(docker);
  if (!pending || pending.active) return;
  const claim = pending.queue.find((entry) => entry.due <= Date.now());
  if (!claim) return;
  const controller = new AbortController();
  pending.active = controller;
  const abortSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  let retry = !reachable;
  try {
    if (!reachable) return;
    if ((await verifyPanel(docker, abortSignal)) !== claim.panel) return warnCleanup();
    abortSignal.throwIfAborted();
    try {
      const info = await docker
        .getContainer(claim.id ?? 'platter-rcon-' + claim.token)
        .inspect({ abortSignal });
      if (!unstarted(info, claim)) return warnCleanup();
      claim.id = info.Id;
      // Docker emits UTC RFC3339. Date.parse also accepts bare numbers.
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(info.Created))
        return warnCleanup();
      const born = Date.parse(info.Created);
      if (!Number.isFinite(born) || born <= 0) return warnCleanup();
      if (Date.now() - born < MIN_AGE) {
        retry = true;
        return;
      }
      abortSignal.throwIfAborted();
      await docker.getContainer(info.Id).remove({ abortSignal });
    } catch (error) {
      retry = !missing(error);
    }
  } catch {
    retry = true;
  } finally {
    pending.active = undefined;
    pending.queue.splice(pending.queue.indexOf(claim), 1);
    if (retry && !controller.signal.aborted) {
      const wait = RETRY_DELAYS[++claim.retries];
      if (wait === undefined) warnCleanup();
      else {
        claim.due = Date.now() + wait;
        pending.queue.push(claim);
      }
    }
  }
}

// Docker stdcopy with stdout only. A header can straddle chunks. Never
// allocate based on a frame size, collect a whole reply or decode UTF-8.
async function* output(raw: Duplex, progress: () => void): AsyncGenerator<Buffer> {
  const header = Buffer.alloc(8);
  let used = 0,
    remaining = 0,
    ready = 0;
  for await (const chunk of raw as AsyncIterable<Buffer>) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!remaining) {
        const copied = chunk.copy(header, used, offset, offset + 8 - used);
        used += copied;
        offset += copied;
        if (used < 8) break;
        used = 0;
        remaining = header.readUInt32BE(4);
        if (header.readUInt32BE(0) !== 0x01000000 || !remaining || remaining > MAX_FRAME)
          throw unavailable();
      }
      const end = Math.min(chunk.length, offset + remaining);
      const bytes = chunk.subarray(offset, end);
      remaining -= bytes.length;
      offset = end;
      if (!bytes.length) continue;
      if (ready < READY.length) {
        if (!READY.subarray(ready, ready + bytes.length).equals(bytes)) throw unavailable();
        ready += bytes.length;
        if (ready === READY.length) {
          if (remaining || end !== chunk.length) throw unavailable();
          yield READY;
        }
      } else {
        progress();
        yield bytes;
      }
    }
  }
  if (used || remaining || ready !== READY.length) throw unavailable();
}

async function launch(
  docker: Docker,
  nodeId: string,
  serverId: string,
  id: string,
  signal: AbortSignal,
) {
  const game = docker.getContainer(id);
  const [panel, boot] = await Promise.all([
    verifyPanel(docker, signal),
    gameBoot(game, nodeId, serverId, id, signal),
  ]);
  signal.throwIfAborted();
  const token = randomUUID();
  let helper: Docker.Container | undefined;
  let raw: Duplex | undefined;
  let channel: Duplex | undefined;
  let idle: NodeJS.Timeout | undefined;
  const cancel = () => {
    clearTimeout(idle);
    idle = undefined;
    channel?.destroy();
    raw?.destroy();
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const launched = await relayImage.create(docker, options(id, token), signal);
    helper = launched.helper;
    signal.throwIfAborted();
    if (!ID.test(helper.id) || helper.id === id) throw unavailable();
    raw = (await helper.attach({
      stream: true,
      hijack: true,
      stdin: true,
      stdout: true,
      stderr: true,
      logs: false,
      abortSignal: signal,
    })) as Duplex;
    raw.on('error', cancel);
    signal.throwIfAborted();
    await helper.start({ abortSignal: signal });
    signal.throwIfAborted();
    const bytes = output(raw, () => idle?.refresh());
    if ((await bytes.next()).done) throw unavailable();
    const [after, info] = await Promise.all([
      gameBoot(game, nodeId, serverId, id, signal),
      helper.inspect({ abortSignal: signal }),
    ]);
    signal.throwIfAborted();
    if (
      boot !== after ||
      !running(info) ||
      info.Id !== helper.id ||
      !launched.ids.has(info.Image) ||
      info.Config.Labels?.[TOKEN] !== token ||
      info.HostConfig.NetworkMode !== 'container:' + id ||
      info.Config.Tty ||
      info.Config.User !== '1001:1001' ||
      info.Config.Healthcheck?.Test?.[0] !== 'NONE' ||
      info.HostConfig.Privileged ||
      !info.HostConfig.ReadonlyRootfs ||
      !info.HostConfig.AutoRemove ||
      info.HostConfig.LogConfig?.Type !== 'none' ||
      !info.HostConfig.CapDrop?.includes('ALL') ||
      !info.HostConfig.SecurityOpt?.some(
        (item: string) => item === 'no-new-privileges' || item === 'no-new-privileges:true',
      ) ||
      info.Mounts.length !== 0 ||
      raw.destroyed ||
      raw.readableEnded
    )
      throw unavailable();

    // Readable.from waits for downstream demand before pulling the next
    // Docker chunk. Writes remain binary and go straight to attached stdin.
    channel = Duplex.from({ readable: Readable.from(bytes, { objectMode: false }), writable: raw });
    // Docker can block AutoRemove while an attached client is paused with
    // a full pipe, even after the helper's 60-second lease expires. Only
    // consuming more output renews this independent transport deadline.
    idle = setTimeout(cancel, 65_000).unref();
    channel.on('error', cancel);
    channel.once('end', cancel);
    channel.once('close', () => {
      clearTimeout(idle);
      idle = undefined;
      signal.removeEventListener('abort', cancel);
      raw?.destroy();
      sessions--;
    });
    return channel;
  } catch {
    signal.removeEventListener('abort', cancel);
    cancel();
    await reap(docker, { panel, game: id, token, id: helper?.id });
    throw unavailable();
  }
}

/** Only called on a local socket. Never rediscover, retry or switch the game
 * container after the caller has selected a specific managed server. */
export async function openRconRelay(
  docker: Docker,
  nodeId: string,
  serverId: string,
  id: string,
  caller: AbortSignal,
): Promise<Duplex> {
  if (caller.aborted || !isId(nodeId, 'nod') || !isId(serverId, 'srv') || !ID.test(id))
    throw unavailable();
  if (opening >= 4 || sessions >= 64)
    throw new PlatterError('rate_limited', 'Private RCON connections are busy. Try again shortly.');
  opening++;
  sessions++;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 12_000);
  timer.unref();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const aborted = new Deferred<never>();
  const cancel = () => aborted.reject(unavailable());
  signal.addEventListener('abort', cancel, { once: true });
  // Release the launch slot when Docker settles, not when a caller stops
  // waiting. In particular, cancelled creates cannot grow an unbounded queue.
  const pending = launch(docker, nodeId, serverId, id, signal)
    .catch(() => {
      sessions--;
      throw unavailable();
    })
    .finally(() => {
      opening--;
    });
  try {
    return await Promise.race([pending, aborted.promise]);
  } catch {
    // A failed concurrent inspect must not leave the other request running.
    deadline.abort();
    throw unavailable();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
