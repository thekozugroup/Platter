import type * as os from 'node:os';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import type Docker from 'dockerode';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { Deferred } from '../../lib/async.js';
import { RconConnection, RCON_TYPE, encodeRconPacket } from '../../minecraft/rcon.js';
import { DRIVER_LABELS } from '../driver.js';
import { DockerDriver } from '../docker.js';
import { relayImage } from '../relay-image.js';
import { openRconRelay, retryRelayCleanup, stopRelayCleanup } from '../rcon-relay.js';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof os>()),
  hostname: () => 'a'.repeat(12),
}));
const panel = 'a'.repeat(64);
const game = 'b'.repeat(64);
const helper = 'c'.repeat(64);
const image = 'sha256:' + 'd'.repeat(64);
const marker = Buffer.from('PLATTER-RCON/1\n');
const node = 'nod_test',
  server = 'srv_local';
beforeEach(() => {
  vi.stubEnv('HOSTNAME', panel.slice(0, 12));
  vi.spyOn(relayImage, 'recognizes').mockImplementation((id) => id === image);
  vi.spyOn(relayImage, 'create').mockImplementation(async (docker, opts, signal) => {
    signal.throwIfAborted();
    return {
      helper: await docker.createContainer({ ...opts, Image: image }),
      ids: new Set([image]),
    };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function frame(payload: Buffer, channel = 1) {
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function engine() {
  const state = {
    Running: true,
    Status: 'running',
    Paused: false,
    Restarting: false,
    StartedAt: '2026-05-21T09:00:00Z',
    Pid: 321,
  };
  const target = {
    Id: game,
    State: { ...state },
    HostConfig: { NetworkMode: 'default' },
    Config: {
      Labels: {
        [DRIVER_LABELS.managed]: 'true',
        [DRIVER_LABELS.serverId]: server,
        [DRIVER_LABELS.nodeId]: node,
        [DRIVER_LABELS.blueprint]: 'minecraft-java',
      } as Record<string, string>,
    },
  };
  const self = {
    Id: panel,
    Image: image,
    Config: { Hostname: panel.slice(0, 12) },
    State: { ...state },
  };
  const writes: Buffer[] = [];
  const raw = new Duplex({
    read() {},
    write(data, _encoding, callback) {
      writes.push(Buffer.from(data));
      callback();
    },
  });
  let options: Docker.ContainerCreateOptions;
  const relay = {
    id: helper,
    attach: vi.fn(async () => raw),
    start: vi.fn(async () => {
      raw.push(frame(marker));
    }),
    inspect: vi.fn(async () => ({
      Id: helper,
      Image: image,
      State: { ...state },
      Config: options,
      HostConfig: options.HostConfig!,
      Mounts: [] as { Type: string; Destination: string }[],
    })),
    remove: vi.fn(async () => {}),
  };
  const create = vi.fn(async (spec: Docker.ContainerCreateOptions) => {
    options = spec;
    return relay;
  });
  const inspect = vi.fn(async () => target);
  const get = vi.fn((id: string) => {
    if (id === game) return { inspect };
    if (id === panel.slice(0, 12)) return { inspect: async () => self };
    if (id === helper || id === options?.name) return relay;
    throw Error('unexpected container');
  });
  const docker = { getContainer: get, createContainer: create } as unknown as Docker;
  const abort = new AbortController();
  const launch = (id = game, signal = abort.signal) =>
    openRconRelay(docker, node, server, id, signal);
  return {
    launch,
    docker,
    abort,
    writes,
    raw,
    relay,
    create,
    get,
    inspect,
    options: () => options,
    self,
    target,
  };
}

const unavailable = { code: 'service_unavailable' };
const minute = 60_000;
function lostCreate() {
  const e = engine();
  const create = e.create.getMockImplementation()!;
  e.create.mockImplementation(async (spec) => {
    await create(spec);
    throw Error('private engine detail');
  });
  const original = e.relay.inspect.getMockImplementation()!;
  const created = new Date().toISOString();
  const inspect = async () => {
    const info = await original();
    return {
      ...info,
      Name: '/' + e.options().name,
      Created: created,
      State: {
        ...info.State,
        Running: false,
        Status: 'created',
        Pid: 0,
        StartedAt: '0001-01-01T00:00:00Z',
      },
      Config: {
        ...info.Config,
        Labels: { ...info.Config.Labels, 'sh.platter.component': 'private-rcon' },
      },
      HostConfig: { ...info.HostConfig, Privileged: false },
    };
  };
  e.relay.inspect.mockImplementation(inspect);
  return { ...e, unstarted: inspect };
}
async function orphan() {
  const e = lostCreate();
  e.relay.inspect.mockRejectedValueOnce(new Error('private engine unavailable'));
  await expect(e.launch()).rejects.toMatchObject(unavailable);
  expect(e.relay.remove).not.toHaveBeenCalled();
  return e;
}

describe('Private Minecraft relay', () => {
  it('pins the verified relay image and the identified game network, never an image tag or admin port', async () => {
    const e = engine();
    vi.stubEnv('PLATTER_IMAGE', 'mutable:tag');
    const channel = await e.launch();
    try {
      expect(e.options()).toMatchObject({
        Image: image,
        User: '1001:1001',
        Tty: false,
        OpenStdin: true,
        StdinOnce: true,
        Entrypoint: ['/app/target/release/platter-net'],
        Cmd: ['rcon'],
        Healthcheck: { Test: ['NONE'] },
        HostConfig: {
          NetworkMode: 'container:' + game,
          AutoRemove: true,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          LogConfig: { Type: 'none' },
          PidsLimit: 8,
          Memory: 16 * 1024 * 1024,
        },
      });
      expect(e.options()).not.toHaveProperty('Env');
      for (const field of ['Binds', 'Mounts', 'Tmpfs', 'PortBindings'])
        expect(e.options().HostConfig).not.toHaveProperty(field);
      expect(e.inspect).toHaveBeenCalledTimes(2);
      expect(e.relay.attach).toHaveBeenCalledBefore(e.relay.start);
      expect(e.writes).toEqual([]);
    } finally {
      channel.destroy();
    }
  });

  it('retires an open private channel and rejects stale connectors before daemon access', async () => {
    const e = engine();
    const driver = new DockerDriver({ nodeId: node, endpoint: '/tmp/unused-fixture.sock' });
    Object.assign(driver, { docker: e.docker });
    const open = () => driver.openRcon(server, game, e.abort.signal);
    const channel = await open();
    const closed = new Promise<void>((resolve) => channel.once('close', resolve));
    driver.retireRcon();
    await closed;
    expect(e.raw.destroyed).toBe(true);
    e.get.mockClear();
    await expect(open()).rejects.toMatchObject(unavailable);
    expect(e.get).not.toHaveBeenCalled();
    expect(e.create).toHaveBeenCalledTimes(1);
    expect(e.writes).toEqual([]);
  });

  it('never opens on a remote engine, guessed ID, mismatched hostname or cancelled request', async () => {
    const e = engine();
    const remote = new DockerDriver({ nodeId: node, endpoint: 'tcp://invalid:2375' });
    await expect(remote.openRcon(server, game, e.abort.signal)).rejects.toMatchObject({
      code: 'invalid_state',
    });
    await expect(e.launch(game.slice(0, 12))).rejects.toMatchObject(unavailable);
    expect(e.get).not.toHaveBeenCalled();
    vi.stubEnv('HOSTNAME', 'other');
    await expect(e.launch()).rejects.toMatchObject(unavailable);
    expect(e.create).not.toHaveBeenCalled();
    e.abort.abort();
    const before = e.get.mock.calls.length;
    await expect(e.launch()).rejects.toMatchObject(unavailable);
    expect(e.get).toHaveBeenCalledTimes(before);
  });

  it.each([
    ['wrong panel identity', (e: ReturnType<typeof engine>) => (e.self.Id = game)],
    ['mutable tag', (e) => (e.self.Image = 'example:test')],
    ['game mismatch', (e) => (e.target.Id = helper)],
    ['host network', (e) => (e.target.HostConfig.NetworkMode = 'host')],
    ['indirect namespace', (e) => (e.target.HostConfig.NetworkMode = 'container:' + panel)],
    ['paused game', (e) => (e.target.State.Paused = true)],
    ['unmanaged', (e) => (e.target.Config.Labels[DRIVER_LABELS.managed] = 'false')],
    ['other node', (e) => (e.target.Config.Labels[DRIVER_LABELS.nodeId] = 'nod_other')],
    ['other game', (e) => (e.target.Config.Labels[DRIVER_LABELS.blueprint] = 'factorio')],
    ['other server', (e) => (e.target.Config.Labels[DRIVER_LABELS.serverId] = 'srv_other')],
  ] satisfies [string, (instance: ReturnType<typeof engine>) => void][])(
    'refuses %s before creating anything',
    async (_name, mutate) => {
      const e = engine();
      mutate(e);
      await expect(e.launch()).rejects.toMatchObject(unavailable);
      expect(e.create).not.toHaveBeenCalled();
    },
  );

  it('invalidates a relay when the same game ID restarts during launch', async () => {
    const e = engine();
    e.relay.start.mockImplementationOnce(async () => {
      e.target.State.StartedAt = 'new boot';
      e.raw.push(frame(marker));
    });
    await expect(e.launch()).rejects.toMatchObject(unavailable);
    expect(e.raw.destroyed).toBe(true);
    expect(e.writes).toEqual([]);
    expect(e.relay.remove).toHaveBeenCalledTimes(1);
  });

  it('refuses a mount and never removes another helper on a token mismatch', async () => {
    for (const change of ['mount', 'label']) {
      const e = engine();
      const inspect = e.relay.inspect.getMockImplementation()!;
      e.relay.inspect.mockImplementation(async () => {
        const info = await inspect();
        if (change === 'mount') info.Mounts.push({ Type: 'bind', Destination: '/data' });
        else info.Config = { ...info.Config, Labels: {} };
        return info;
      });
      await expect(e.launch()).rejects.toMatchObject(unavailable);
      expect(e.writes).toEqual([]);
      expect(e.relay.remove).toHaveBeenCalledTimes(change === 'mount' ? 1 : 0);
    }
  });

  it.each([
    ['stderr', frame(marker, 2)],
    ['unrecognised marker', frame(Buffer.from('unexpected private message'))],
    ['extra startup bytes', frame(Buffer.concat([marker, Buffer.from('x')]))],
    ['oversized frame', Buffer.from([1, 0, 0, 0, 255, 255, 255, 255])],
    ['truncated header', Buffer.from([1, 0])],
    ['truncated marker', frame(marker).subarray(0, 12)],
  ] as const)('rejects %s without exposing docker output', async (_kind, chunk) => {
    const e = engine();
    e.relay.start.mockImplementationOnce(async () => {
      e.raw.push(chunk);
      e.raw.push(null);
    });
    const err = await e.launch().catch((x: unknown) => x);
    expect(err).toMatchObject(unavailable);
    expect(String(err)).not.toContain('private message');
    expect(e.writes).toEqual([]);
    expect(e.relay.remove).toHaveBeenCalledTimes(1);
  });

  it('handles split stdcopy headers and arbitrary payload bytes, and closes on abort', async () => {
    const e = engine();
    e.relay.start.mockImplementationOnce(async () => {
      for (const b of Buffer.concat([frame(marker.subarray(0, 3)), frame(marker.subarray(3))])) {
        e.raw.push(Buffer.from([b]));
        await tick();
      }
    });
    const channel = await e.launch();
    const payload = Buffer.from([0, 255, 27, 0, 5, 12, 16]);
    const output: Buffer[] = [];
    channel.on('data', (chunk) => output.push(chunk));
    const all = Buffer.concat([frame(payload), frame(payload)]);
    for (const value of all) {
      e.raw.push(Buffer.from([value]));
      await tick();
    }
    expect(Buffer.concat(output)).toEqual(Buffer.concat([payload, payload]));
    channel.write(payload);
    expect(e.writes).toEqual([payload]);
    const closed = new Promise<void>((r) => channel.once('close', r));
    e.abort.abort();
    await closed;
    expect(e.raw.destroyed).toBe(true);
    e.raw.emit('error', new Error('late transport error'));
  });

  it.each(['timeout', 'abort'])(
    'discards buffered writes and unsent jobs after %s',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const e = engine();
      const client = new RconConnection({
        host: 'private.invalid',
        port: 25575,
        password: 'synthetic',
        relay: {
          containerId: game,
          open: (signal) => e.launch(game, AbortSignal.any([signal, e.abort.signal])),
        },
      });
      const submit = (line: string, commandTimeoutMs: number) =>
        client.command(line, { commandTimeoutMs }).catch((err: unknown) => err);
      const active = submit('first', 1000);
      const queued = submit('second', 3000);
      try {
        await tick();
        expect(e.writes).toHaveLength(1);
        // A stalled attachment can buffer a write even when the outer
        // Duplex.from reports no transport backpressure.
        e.raw.cork();
        e.raw.push(
          frame(
            encodeRconPacket({
              id: e.writes[0]!.readInt32LE(4),
              type: RCON_TYPE.command,
              body: '',
            }),
          ),
        );
        await tick();
        expect(e.raw.writableLength).toBeGreaterThan(0);
        if (mode === 'abort') e.abort.abort();
        await vi.advanceTimersByTimeAsync(3001);
        expect(await active).toMatchObject({
          retryable: false,
          message: expect.stringMatching(/may have run/),
        });
        expect(await queued).toMatchObject({
          message: expect.stringMatching(/before this queued command was sent/),
        });
        expect(e.raw.destroyed).toBe(true);
        e.raw.uncork();
        await tick();
        expect(e.writes).toHaveLength(1);
        expect(e.create).toHaveBeenCalledTimes(1);
      } finally {
        client.close();
      }
    },
  );

  it('respects downstream pressure and rejects a corrupt frame after readiness', async () => {
    const e = engine();
    const channel = await e.launch();
    for (let i = 0; i < 64; i++) e.raw.push(frame(Buffer.alloc(8192)));
    await tick();
    expect(channel.readableLength).toBeLessThanOrEqual(128 * 1024);
    const failed = once(channel, 'error');
    channel.resume();
    e.raw.push(frame(Buffer.from('not a reply'), 2));
    await failed;
    expect(channel.destroyed).toBe(true);
  });

  it('releases a paused attach without interrupting active replies on a long session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const e = engine();
    const channel = await e.launch();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(55_000);
      expect(channel.destroyed).toBe(false);
      const next = once(channel, 'data');
      e.raw.push(frame(Buffer.from('reply')));
      await next;
    }
    channel.pause();
    for (let i = 0; i < 64; i++) e.raw.push(frame(Buffer.alloc(8192)));
    await tick();
    await vi.advanceTimersByTimeAsync(64_000);
    expect(e.raw.destroyed).toBe(false);
    channel.write('unanswered');
    await vi.advanceTimersByTimeAsync(1001);
    await tick();
    expect(e.raw.destroyed).toBe(true);
    expect(channel.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a late hijack after cancellation without starting or authenticating', async () => {
    const e = engine();
    const late = new Deferred<Duplex>();
    e.relay.attach.mockReturnValueOnce(late.promise);
    const request = e.launch().catch((err: unknown) => err);
    await tick();
    expect(e.relay.attach).toHaveBeenCalledTimes(1);
    e.abort.abort();
    expect(await request).toMatchObject(unavailable);
    late.resolve(e.raw);
    await tick();
    expect(e.raw.destroyed).toBe(true);
    expect(e.relay.start).not.toHaveBeenCalled();
    expect(e.relay.remove).toHaveBeenCalledTimes(1);
    expect(e.writes).toEqual([]);
  });

  it('sanitizes private Docker failures and recovers an ambiguous create only by its token', async () => {
    const e = lostCreate();
    const failure = await e.launch().catch((err: unknown) => err);
    expect(failure).toMatchObject(unavailable);
    expect(String(failure)).not.toContain('private engine detail');
    expect(e.relay.remove).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
    expect(e.get).toHaveBeenCalledWith(e.options().name);
    expect(e.relay.remove).toHaveBeenCalledTimes(1);
    expect(e.relay.start).not.toHaveBeenCalled();
  });

  it('bounds cancelled creates until they settle, then reaps every late result', async () => {
    const entries = Array.from({ length: 4 }, () => engine());
    const gate = new Deferred<void>();
    const calls = entries.map((e) => {
      const create = e.create.getMockImplementation()!;
      e.create.mockImplementation(async (options) => {
        await gate.promise;
        return create(options);
      });
      return e.launch().catch((err: unknown) => err);
    });
    await tick();
    for (const e of entries) e.abort.abort();
    for (const response of await Promise.all(calls)) expect(response).toMatchObject(unavailable);
    const other = engine();
    await expect(other.launch()).rejects.toMatchObject({ code: 'rate_limited' });
    expect(other.create).not.toHaveBeenCalled();
    gate.resolve(undefined);
    await tick();
    for (const e of entries) {
      expect(e.relay.remove).toHaveBeenCalledTimes(1);
      expect(e.relay.attach).not.toHaveBeenCalled();
    }
    (await other.launch()).destroy();
  });

  it('stops a stalled startup internally and closes the unclaimed hijacked stream', async () => {
    vi.useFakeTimers();
    const e = engine();
    e.relay.start.mockResolvedValueOnce(undefined);
    const response = e.launch().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(12001);
    expect(await response).toMatchObject(unavailable);
    expect(e.raw.destroyed).toBe(true);
    await tick();
    expect(e.relay.remove).toHaveBeenCalledTimes(1);
  });
});

describe('unacknowledged RCON creates', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T00:00:00Z'));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * minute);

  it('rechecks only our cold, unused name after an outage and removes only by the verified ID', async () => {
    const e = await orphan();
    const other = engine();
    later(4);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.inspect).toHaveBeenCalledTimes(1);
    later(1);
    await retryRelayCleanup(other.docker, true);
    expect(other.get).not.toHaveBeenCalled();
    await retryRelayCleanup(e.docker, false);
    expect(e.relay.inspect).toHaveBeenCalledTimes(1);
    later(15);
    await Promise.all([retryRelayCleanup(e.docker, true), retryRelayCleanup(e.docker, true)]);
    expect(e.relay.inspect).toHaveBeenCalledTimes(2);
    expect(e.get.mock.calls.at(-1)).toEqual([helper]);
    expect(e.relay.remove).toHaveBeenCalledExactlyOnceWith({
      abortSignal: expect.any(AbortSignal),
    });
    expect(e.relay.start).not.toHaveBeenCalled();
    expect(e.relay.attach).not.toHaveBeenCalled();
    expect(e.writes).toEqual([]);
    later(90);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.inspect).toHaveBeenCalledTimes(2);
  });

  it('gives the daemon time to finish a create after a transient missing name', async () => {
    const e = lostCreate();
    e.relay.inspect.mockRejectedValueOnce({ statusCode: 404 });
    await expect(e.launch()).rejects.toMatchObject(unavailable);
    later(6);
    const recent = await e.unstarted();
    recent.Created = new Date().toISOString();
    e.relay.inspect.mockResolvedValueOnce(recent);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.remove).not.toHaveBeenCalled();
    later(15);
    e.relay.remove.mockRejectedValueOnce(new Error('private engine detail'));
    await retryRelayCleanup(e.docker, true);
    later(60);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.remove).toHaveBeenCalledTimes(2);
    expect(e.relay.inspect).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['wrong helper', (row) => (row.Id = game)],
    ['wrong token', (row) => (row.Config.Labels = {} as typeof row.Config.Labels)],
    ['wrong component', (row) => (row.Config.Labels['sh.platter.component'] = 'other')],
    ['renamed', (row) => (row.Name += '.other')],
    ['other image', (row) => (row.Image = 'sha256:' + 'f'.repeat(64))],
    ['other network', (row) => (row.HostConfig.NetworkMode = 'host')],
    ['altered command', (row) => (row.Config.Cmd = ['other'])],
    ['running', (row) => (row.State.Running = true)],
    ['exited', (row) => (row.State.Status = 'exited')],
    ['started once', (row) => (row.State.StartedAt = '2026-09-01T00:00:00Z')],
    ['mounted', (row) => row.Mounts.push({ Type: 'bind', Destination: '/private' })],
    ['privileged', (row) => (row.HostConfig.Privileged = true)],
    ['no age', (row) => (row.Created = 'invalid')],
    ['invalid date', (row) => (row.Created = '1')],
  ] satisfies [
    string,
    (row: Awaited<ReturnType<ReturnType<typeof lostCreate>['unstarted']>>) => unknown,
  ][])('skips a %s candidate', async (_what, mutate) => {
    const e = await orphan();
    const info = await e.unstarted();
    mutate(info);
    e.relay.inspect.mockResolvedValueOnce(info);
    later(10);
    await retryRelayCleanup(e.docker, true);
    later(90);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.remove).not.toHaveBeenCalled();
  });
  it('does not follow a changed daemon or a changed ID on a known create', async () => {
    const e = await orphan();
    e.self.Id = panel.slice(0, 12) + '0'.repeat(52);
    later(10);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.inspect).toHaveBeenCalledTimes(1);
    const known = engine();
    known.relay.attach.mockRejectedValueOnce(new Error('before start'));
    known.relay.inspect.mockRejectedValueOnce(new Error('unavailable'));
    await expect(known.launch()).rejects.toMatchObject(unavailable);
    const info = await known.relay.inspect();
    info.Id = 'e'.repeat(64);
    known.relay.inspect.mockResolvedValueOnce(info);
    later(10);
    await retryRelayCleanup(known.docker, true);
    expect(known.relay.remove).not.toHaveBeenCalled();
  });
  it('pins a recovered ID across failures and never follows its replacement', async () => {
    const e = lostCreate();
    e.relay.remove.mockRejectedValueOnce(new Error('lost removal'));
    await expect(e.launch()).rejects.toMatchObject(unavailable);
    const replacement = await e.unstarted();
    replacement.Id = 'f'.repeat(64);
    e.relay.inspect.mockResolvedValueOnce(replacement);
    later(10);
    await retryRelayCleanup(e.docker, true);
    expect(e.get.mock.calls.at(-1)).toEqual([helper]);
    expect(e.relay.remove).toHaveBeenCalledTimes(1);
  });
  it('bounds a burst of lost creates without discovering unrelated containers', async () => {
    const e = lostCreate();
    for (let i = 0; i < 20; i++) {
      e.relay.inspect.mockRejectedValueOnce(new Error('lost'));
      await expect(e.launch()).rejects.toMatchObject(unavailable);
    }
    later(6);
    const get = e.get.getMockImplementation()!;
    e.get
      .mockClear()
      .mockImplementation((id) => (id.startsWith('platter-rcon-') ? e.relay : get(id)));
    const lookups = e.relay.inspect.mock.calls.length;
    for (let i = 0; i < 20; i++) await retryRelayCleanup(e.docker, true);
    expect(e.relay.inspect.mock.calls.length - lookups).toBe(16);
    const requested = e.get.mock.calls
      .map(([id]) => id)
      .filter((id) => id.startsWith('platter-rcon-'));
    expect(requested).toEqual(e.create.mock.calls.slice(0, 16).map(([opts]) => opts.name));
    expect(e.relay.remove).not.toHaveBeenCalled();
  });
  it('aborts a pending maintenance inspection on shutdown and never dispatches a later removal', async () => {
    const e = await orphan();
    later(7);
    const pending = new Deferred<Awaited<ReturnType<typeof e.relay.inspect>>>();
    e.relay.inspect.mockReturnValueOnce(pending.promise);
    const cleanup = retryRelayCleanup(e.docker, true);
    await tick();
    const opts = e.relay.inspect.mock.calls.at(-1) as unknown as [{ abortSignal: AbortSignal }];
    stopRelayCleanup(e.docker);
    expect(opts[0].abortSignal.aborted).toBe(true);
    pending.resolve(await e.unstarted());
    await cleanup;
    later(120);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.remove).not.toHaveBeenCalled();
  });
  it('retires unresolved candidates and reports a private, actionable warning just once', async () => {
    later(300);
    const e = await orphan();
    for (const minutes of [5, 15, 60]) {
      later(minutes);
      e.relay.inspect.mockRejectedValueOnce(new Error('private engine detail'));
      await retryRelayCleanup(e.docker, true);
    }
    const calls = vi.mocked(process.stderr.write).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toContain('Inspect Docker containers labeled sh.platter.rcon-relay');
    expect(calls[0]![0]).not.toContain('private engine detail');
    expect(calls[0]![0]).not.toContain(e.options().name);
    later(100);
    await retryRelayCleanup(e.docker, true);
    expect(e.relay.inspect).toHaveBeenCalledTimes(4);
  });
});
