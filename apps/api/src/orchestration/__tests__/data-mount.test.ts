import { mkdir, readFile, readdir, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import * as timers from '../../lib/async.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Deferred } from '../../lib/async.js';
import { serverDataDir } from '../../lib/paths.js';
import { measureDiskUsage } from '../../lib/storage.js';
import { DRIVER_LABELS, type ContainerSpec } from '../driver.js';
import { DockerDriver } from '../docker.js';

const engine = vi.hoisted(() => ({
  inspect: vi.fn(),
  attach: vi.fn(),
  start: vi.fn(),
  wait: vi.fn(),
  remove: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
}));
vi.mock('dockerode', () => ({
  default: class {
    createContainer = engine.create;
    listContainers = engine.list;
    getContainer = () => ({
      inspect: engine.inspect,
      attach: engine.attach,
      remove: engine.remove,
      start: engine.start,
    });
    getImage = () => ({ inspect: async () => ({}) });
  },
}));
vi.mock(import('../../lib/storage.js'), async (original) => ({
  ...(await original()),
  measureDiskUsage: vi.fn(),
}));
const local = '/tmp/docker-test.sock';
const tcp = 'tcp://test-docker-proxy:2375';
const id = 'srv_local';
const root = serverDataDir(id);
function driver(endpoint = local) {
  return new DockerDriver({ nodeId: 'nod_test', endpoint });
}
function container(source: string) {
  return {
    Config: { WorkingDir: '/game' },
    Mounts: [
      { Type: 'bind', Source: '/irrelevant', Destination: '/log' },
      { Type: 'bind', Source: source, Destination: '/game' },
    ],
  };
}
beforeEach(() => {
  vi.stubEnv('PLATTER_IMAGE', 'platter:test');
  engine.create.mockResolvedValue({
    start: engine.start,
    wait: engine.wait,
    remove: engine.remove,
  });
  engine.start.mockResolvedValue({});
  engine.wait.mockResolvedValue({ StatusCode: 0 });
  engine.remove.mockResolvedValue({});
  engine.list.mockResolvedValue([{ Id: 'ctr' }]);
  engine.inspect.mockResolvedValue(container(root));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function expireCallers(ms: number) {
  const timeout = new Deferred<never>();
  const original = timers.withTimeout;
  vi.spyOn(timers, 'withTimeout').mockImplementation(
    <T>(work: Promise<T>, delay: number, message: string) =>
      delay === ms ? Promise.race([work, timeout.promise]) : original(work, delay, message),
  );
  return timeout;
}

describe('Minecraft readiness', () => {
  const ping = "localhost:25565 : version=1.21.1 online=0 max=20 motd='private'";
  it.each([
    ['healthy', 0, ping, true],
    ['healthy', 0, 'Healthcheck disabled', false],
    ['healthy', 0, 'Java process suspended by Autopause function', false],
    ['healthy', 1, ping, false],
    ['starting', 0, ping, false],
    ['unhealthy', 0, ping, false],
  ] as const)(
    'requires the latest successful ping (%s, %d, %s)',
    async (status, exit, output, expected) => {
      engine.inspect.mockResolvedValue({
        Id: 'ctr',
        State: {
          Running: true,
          Status: 'running',
          Health: {
            Status: status,
            Log: [
              { ExitCode: 0, Output: ping },
              { ExitCode: exit, Output: output },
            ],
          },
        },
      });
      const state = await driver().inspect(id);
      expect(Boolean(state.minecraftResponding)).toBe(expected);
      expect(JSON.stringify(state)).not.toContain('private');
    },
  );
});

it('marks only pings started after the exact Docker boot for a pack checkpoint', async () => {
  const ping = 'localhost:25565 : online=0 max=20 motd=private';
  const StartedAt = '2026-01-01T00:00:10.100Z';
  for (const Start of [
    undefined,
    'invalid',
    StartedAt,
    '2026-01-01T00:00:09Z',
    '2026-01-01T00:00:11Z',
  ]) {
    engine.inspect.mockResolvedValue({
      Id: 'ctr',
      State: {
        Running: true,
        Status: 'running',
        StartedAt,
        Health: { Status: 'healthy', Log: [{ Start, ExitCode: 0, Output: ping }] },
      },
    });
    const state = await driver().inspect(id);
    expect(Boolean(state.minecraftProbeSinceBoot)).toBe(Start === '2026-01-01T00:00:11Z');
    expect(JSON.stringify(state)).not.toContain('private');
  }
});

describe('console deadlines', () => {
  it('does not send a stale pause after a timed out attach resolves', async () => {
    const timeout = expireCallers(5000);
    const attaching = new Deferred<PassThrough>();
    engine.attach.mockReturnValue(attaching.promise);
    const command = driver().writeStdin(id, 'save-off');
    await vi.waitFor(() => expect(engine.attach).toHaveBeenCalled());
    timeout.reject(new Error('timeout'));
    await expect(command).rejects.toThrow('timeout');
    expect(engine.attach.mock.calls[0]![0].abortSignal.aborted).toBe(true);
    const late = new PassThrough();
    const write = vi.spyOn(late, 'write');
    attaching.resolve(late);
    await vi.waitFor(() => expect(late.destroyed).toBe(true));
    expect(write).not.toHaveBeenCalled();
  });

  it('disconnects a stalled writer and leaves the next console command usable', async () => {
    const timeout = expireCallers(5000);
    const stream = new PassThrough();
    const stalled = vi.spyOn(stream, 'write').mockReturnValue(false);
    engine.attach.mockResolvedValueOnce(stream);
    const d = driver();
    const command = d.writeStdin(id, 'save-off');
    await vi.waitFor(() => expect(stalled).toHaveBeenCalled());
    timeout.reject(new Error('timeout'));
    await expect(command).rejects.toThrow('timeout');
    expect(stream.destroyed).toBe(true);
    vi.restoreAllMocks();
    const live = new PassThrough();
    engine.attach.mockResolvedValueOnce(live);
    await d.writeStdin(id, 'save-on');
    expect(live.read().toString()).toBe('save-on\n');
    expect(live.writableEnded).toBe(true);
  });
});

describe('storage on the selected daemon', () => {
  it('shares a cold image copy after a caller times out, including during cleanup', async () => {
    const timeout = expireCallers(3000);
    const creating = new Deferred<unknown>();
    const cleanup = new Deferred<void>();
    engine.create.mockReturnValueOnce(creating.promise);
    engine.remove.mockReturnValueOnce(cleanup.promise);
    const d = driver();
    const check = d.dataMountStatus();
    await vi.waitFor(() => expect(engine.create).toHaveBeenCalledTimes(1));
    timeout.reject(new Error('cold image'));
    expect(await check).toMatchObject({ skipped: true });
    expect(await d.dataMountStatus()).toMatchObject({ skipped: true });
    creating.resolve({ start: engine.start, wait: engine.wait, remove: engine.remove });
    await vi.waitFor(() => expect(engine.remove).toHaveBeenCalledTimes(1));
    expect(await d.dataMountStatus()).toMatchObject({ skipped: true });
    cleanup.resolve();
    vi.restoreAllMocks();
    await expect(d.assertDataMount()).resolves.toBeUndefined();
    expect(engine.create).toHaveBeenCalledTimes(1);
    expect(engine.start).toHaveBeenCalledTimes(1);
  });

  it.each([local, tcp])(
    'proves a read-only marker on %s and shares only the successful result',
    async (endpoint) => {
      const d = driver(endpoint);
      let marker = '';
      engine.start.mockImplementation(async () => {
        const options = engine.create.mock.calls.at(-1)![0];
        const mount = options.HostConfig.Mounts[0];
        expect(mount.ReadOnly).toBe(true);
        expect(options.HostConfig.NetworkMode).toBe('none');
        expect(options.HostConfig.ReadonlyRootfs).toBe(true);
        expect(options.HostConfig.CapDrop).toEqual(['ALL']);
        expect(options.Entrypoint).toEqual(['/usr/bin/test']);
        const token = path.basename(options.Cmd[1]);
        marker = path.join(mount.Source, token);
        expect(await readFile(marker, 'utf8')).toBe(token);
      });
      await Promise.all([d.assertDataMount(id), d.assertDataMount(id)]);
      expect(engine.create).toHaveBeenCalledTimes(1);
      expect(engine.remove).toHaveBeenCalledWith({ force: true, v: true });
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      await driver(endpoint).assertDataMount(id);
      expect(engine.create).toHaveBeenCalledTimes(2);
    },
  );
  it('invalidates a cached proof after the servers directory is replaced', async () => {
    const d = driver();
    await d.assertDataMount(id);
    const servers = path.dirname(root);
    await rename(servers, servers + '-original');
    await mkdir(servers);
    try {
      await expect(d.assertDataMount(id)).rejects.toThrow(/storage changed/);
      expect(await readdir(servers)).toEqual([]);
      await d.assertDataMount(id);
      expect(engine.create).toHaveBeenCalledTimes(2);
    } finally {
      await rm(servers, { recursive: true });
      await rename(servers + '-original', servers);
    }
  });

  it('refuses a linked probe before publishing a marker', async () => {
    const servers = path.dirname(root);
    await mkdir(servers, { recursive: true });
    const dir = path.join(servers, '.platter-mount-probe');
    const outside = path.join(servers, 'outside');
    await mkdir(outside);
    await rm(dir, { recursive: true, force: true });
    await symlink(outside, dir);
    try {
      await expect(driver().assertDataMount(id)).rejects.toMatchObject({ code: 'invalid_state' });
      expect(engine.create).not.toHaveBeenCalled();
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(dir);
    }
  });

  it('refuses skipped and failed probes, retries them, and checks the actual game binding', async () => {
    const d = driver(tcp);
    engine.create.mockRejectedValueOnce(new Error('daemon offline'));
    await expect(d.assertDataMount(id)).rejects.toMatchObject({ code: 'invalid_state' });
    engine.wait.mockResolvedValueOnce({ StatusCode: 1 });
    await expect(d.assertDataMount(id)).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(d.assertDataMount(id)).resolves.toBeUndefined();
    expect(engine.create).toHaveBeenCalledTimes(3);
    engine.inspect.mockResolvedValueOnce(container('/other/host'));
    await expect(d.assertDataMount(id)).rejects.toMatchObject({ code: 'invalid_state' });
  });
  it('walks only the exact local bind and ignores unrelated mounts', async () => {
    vi.mocked(measureDiskUsage).mockResolvedValueOnce(45);
    expect(await driver().diskUsage(id)).toBe(45);
    expect(measureDiskUsage).toHaveBeenCalledWith(root);
  });
  it('does not trust identical path strings when a Unix socket points at another host', async () => {
    const d = driver();
    const exec = vi
      .spyOn(d, 'exec')
      .mockResolvedValue({ exitCode: 0, stdout: '72\t/game', stderr: '' });
    engine.wait.mockResolvedValue({ StatusCode: 1 });
    engine.inspect.mockResolvedValueOnce({ ...container(root), State: { Running: false } });
    await expect(d.diskUsage(id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(exec).not.toHaveBeenCalled();
    engine.inspect.mockResolvedValueOnce({ ...container(root), State: { Running: true } });
    expect(await d.diskUsage(id)).toBe(72);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(measureDiskUsage).not.toHaveBeenCalled();
  });

  it.each([local, tcp])(
    'measures retained files for an absent game only after proof on %s',
    async (endpoint) => {
      engine.list.mockResolvedValue([]);
      const d = driver(endpoint);
      engine.wait.mockResolvedValueOnce({ StatusCode: 1 });
      await expect(d.diskUsage(id)).rejects.toMatchObject({ code: 'invalid_state' });
      expect(measureDiskUsage).not.toHaveBeenCalled();
      vi.mocked(measureDiskUsage).mockResolvedValueOnce(751);
      expect(await d.diskUsage(id)).toBe(751);
      expect(measureDiskUsage).toHaveBeenCalledWith(root);
      await expect(d.diskUsage('../outside')).rejects.toMatchObject({ code: 'not_found' });
      expect(measureDiskUsage).toHaveBeenCalledTimes(1);
    },
  );
  it('measures a stopped game through a verified TCP bind and never executes du there', async () => {
    const d = driver(tcp);
    const exec = vi.spyOn(d, 'exec');
    engine.inspect.mockResolvedValue({ ...container(root), State: { Running: false } });
    vi.mocked(measureDiskUsage).mockResolvedValueOnce(123);
    expect(await d.diskUsage(id)).toBe(123);
    engine.inspect.mockResolvedValue({ ...container('/other'), State: { Running: false } });
    await expect(d.diskUsage(id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(measureDiskUsage).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
  });
  it('shares overlapping remote scans, bounds pending commands and releases failed slots', async () => {
    const d = driver(tcp);
    const gate = new Deferred<{ exitCode: number; stdout: string; stderr: string }>();
    const exec = vi.spyOn(d, 'exec').mockReturnValue(gate.promise);
    const readings = Promise.allSettled(
      [id, id, 'srv_two', 'srv_three', 'srv_four'].map((key) => d.diskUsage(key)),
    );
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(4));
    await expect(d.diskUsage('srv_five')).rejects.toMatchObject({ code: 'rate_limited' });
    gate.resolve({ exitCode: 1, stdout: '', stderr: 'failed' });
    expect((await readings).every((result) => result.status === 'rejected')).toBe(true);
    exec.mockResolvedValueOnce({ exitCode: 0, stdout: '0\t/game', stderr: '' });
    expect(await d.diskUsage(id)).toBe(0);
  });
  it('does not scan a host path supplied by a different daemon and rejects failed du', async () => {
    const d = driver(tcp);
    engine.inspect.mockResolvedValue(container('/unrelated'));
    const exec = vi
      .spyOn(d, 'exec')
      .mockResolvedValue({ exitCode: 0, stdout: '98\t/game', stderr: '' });
    expect(await d.diskUsage(id)).toBe(98);
    expect(measureDiskUsage).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith(id, ['du', '-sb', '/game'], expect.anything());
    for (const output of [
      { exitCode: 1, stdout: '12' },
      { exitCode: 0, stdout: '12bad' },
      { exitCode: 0, stdout: '-1' },
    ]) {
      exec.mockResolvedValueOnce({ ...output, stderr: '' });
      await expect(d.diskUsage(id)).rejects.toMatchObject({ code: 'driver_error' });
    }
  });
});

describe('image working directory and server data bind', () => {
  const spec: ContainerSpec = {
    serverId: id,
    name: 'Test',
    image: 'test:local',
    command: null,
    env: { PASSWORD: 'private' },
    dataHostPath: root,
    dataPath: '/game',
    ports: [],
    interactive: true,
    labels: { [DRIVER_LABELS.dataPath]: '/app' },
    limits: { memoryMb: 512, swapMb: 0, cpuCores: 1, ioWeight: 500, pidsLimit: 64 },
  };

  function labelled(target = '/game', source = root) {
    return {
      ...container(source),
      Config: {
        WorkingDir: '/app',
        Labels: { [DRIVER_LABELS.dataPath]: target },
      },
    };
  }

  it('leaves an out-of-band start intact when Docker refuses to remove the container', async () => {
    const d = driver();
    engine.inspect.mockResolvedValueOnce({ ...container(root), State: { Running: false } });
    engine.remove.mockRejectedValueOnce(Object.assign(new Error('running'), { statusCode: 409 }));
    await expect(d.recreate(spec)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(engine.remove).toHaveBeenCalledExactlyOnceWith({ force: false, v: false });
    expect(engine.create).not.toHaveBeenCalled();
  });

  it('replaces an old stopped container without overriding the image working directory', async () => {
    const d = driver();
    engine.inspect.mockResolvedValueOnce({ ...container(root), State: { Running: false } });
    await d.recreate(spec);
    expect(engine.remove).toHaveBeenCalledWith({ force: false, v: false });
    const options = engine.create.mock.calls[0]![0];
    expect(options).not.toHaveProperty('WorkingDir');
    expect(options).toMatchObject({
      Labels: { [DRIVER_LABELS.dataPath]: '/game' },
      HostConfig: { Mounts: [{ Type: 'bind', Source: root, Target: '/game', ReadOnly: false }] },
    });
    expect(options.HostConfig).not.toHaveProperty('Binds');
    expect(JSON.stringify(options.Labels)).not.toContain('private');
    engine.inspect.mockResolvedValue(labelled());
    await d.start(id);
    await driver().assertDataMount(id);
    vi.mocked(measureDiskUsage).mockResolvedValueOnce(5);
    expect(await d.diskUsage(id)).toBe(5);
    expect(measureDiskUsage).toHaveBeenCalledWith(root);
  });

  it('uses the data bind for live remote measurements even with a relative launcher', async () => {
    const d = driver(tcp);
    engine.inspect.mockResolvedValue(labelled());
    const exec = vi
      .spyOn(d, 'exec')
      .mockResolvedValue({ exitCode: 0, stdout: '55 /game', stderr: '' });
    expect(await d.diskUsage(id)).toBe(55);
    expect(exec).toHaveBeenCalledWith(id, ['du', '-sb', '/game'], expect.anything());
  });

  it.each(['', '/', '/game/', '/app', '/x/../game', 'game', '/game:ro'])(
    'rejects invalid or unmatched label %j without falling back to a matching working directory',
    async (target) => {
      const d = driver();
      const info = labelled(target);
      info.Config.WorkingDir = '/game';
      engine.inspect.mockResolvedValue(info);
      await expect(d.assertDataMount(id)).rejects.toMatchObject({ code: 'invalid_state' });
      await expect(d.diskUsage(id)).rejects.toMatchObject({ code: 'invalid_state' });
      await expect(d.recreate(spec)).rejects.toMatchObject({ code: 'invalid_state' });
      expect(engine.remove).toHaveBeenCalledTimes(1); // Only the read-only marker probe.
      expect(measureDiskUsage).not.toHaveBeenCalled();
    },
  );

  it('rejects foreign data sources despite a valid label or an attempted spec override', async () => {
    const d = driver();
    engine.inspect.mockResolvedValue(labelled('/game', '/wrong'));
    await expect(d.assertDataMount(id)).rejects.toMatchObject({ code: 'invalid_state' });
    engine.remove.mockClear();
    await expect(d.start(id)).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(d.recreate(spec)).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(d.recreate({ ...spec, dataHostPath: '/wrong' })).rejects.toMatchObject({
      code: 'invalid_state',
    });
    expect(engine.remove).not.toHaveBeenCalled();
  });

  it('preflights a deletion without a marker and checks the actual mounts again at removal', async () => {
    const d = driver();
    vi.stubEnv('PLATTER_IMAGE', '');
    engine.list.mockResolvedValueOnce([]);
    await expect(d.assertReplaceable(id)).resolves.toBeUndefined();
    expect(engine.inspect).not.toHaveBeenCalled();
    await d.assertReplaceable(id);
    expect(engine.create).not.toHaveBeenCalled();

    engine.inspect.mockResolvedValueOnce(labelled('/game', '/moved'));
    await expect(d.remove(id, { removeVolume: true })).rejects.toMatchObject({
      code: 'invalid_state',
    });
    expect(engine.remove).not.toHaveBeenCalled();
    await d.remove(id, { removeVolume: true });
    expect(engine.remove).toHaveBeenCalledWith({ force: true, v: true });
  });

  it.each([true, false])(
    'blocks shadowed worlds before backup, start, replacement and deletion (running=%s)',
    async (running) => {
      const d = driver();
      const info = running ? labelled() : container(root);
      info.Mounts.push({ Type: 'volume', Source: '/host/private', Destination: '/game/Worlds' });
      engine.inspect.mockResolvedValue({ ...info, State: { Running: running } });
      await expect(d.assertDataMount(id)).rejects.toThrow('recover the mounted files');
      engine.remove.mockClear();
      engine.start.mockClear();
      await expect(d.diskUsage(id)).rejects.toThrow('nested Docker mount');
      await expect(d.start(id)).rejects.toThrow('nested Docker mount');
      await expect(d.recreate(spec)).rejects.toThrow('nested Docker mount');
      await expect(d.assertReplaceable(id)).rejects.toThrow('nested Docker mount');
      await expect(d.remove(id, { removeVolume: true })).rejects.toThrow('nested Docker mount');
      expect(measureDiskUsage).not.toHaveBeenCalled();
      expect(engine.start).not.toHaveBeenCalled();
      expect(engine.remove).not.toHaveBeenCalled();
    },
  );
});

describe('Satisfactory readiness', () => {
  const check = ['CMD-SHELL', 'bash /home/steam/healthcheck.sh'];
  it.each([
    [check, 'healthy', 0, 'ready'],
    [['CMD', 'bash', '/home/steam/healthcheck.sh'], 'healthy', 0, 'ready'],
    [check, 'starting', 0, 'pending'],
    [check, 'unhealthy', 0, 'pending'],
    [check, 'healthy', 1, 'pending'],
    [check, 'healthy', undefined, 'pending'],
    [['NONE'], 'healthy', 0, 'unavailable'],
    [undefined, 'healthy', 0, 'unavailable'],
    [['CMD-SHELL', 'pgrep FactoryServer'], 'healthy', 0, 'unavailable'],
  ] as const)(
    'uses the current API probe for %j %s exit %s',
    async (test, status, exit, expected) => {
      engine.inspect.mockResolvedValue({
        Id: 'ctr',
        Config: {
          Labels: { [DRIVER_LABELS.blueprint]: 'satisfactory' },
          Healthcheck: { Test: test },
        },
        State: {
          Running: true,
          Status: 'running',
          Health: {
            Status: status,
            Log:
              exit === undefined
                ? []
                : [
                    { ExitCode: 0, Output: 'true' },
                    { ExitCode: exit, Output: 'wrapper private output' },
                  ],
          },
        },
      });
      const state = await driver().inspect(id);
      expect(state.satisfactoryHealth).toBe(expected);
      expect(JSON.stringify(state)).not.toContain('private');
    },
  );
});
