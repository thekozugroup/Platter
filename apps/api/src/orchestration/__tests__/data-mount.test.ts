import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { serverDataDir } from '../../lib/paths.js';
import { measureDiskUsage } from '../../lib/storage.js';
import { DockerDriver } from '../docker.js';

const engine = vi.hoisted(() => ({
  inspect: vi.fn(),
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
    getContainer = () => ({ inspect: engine.inspect });
  },
}));
vi.mock('../../lib/storage.js', () => ({ measureDiskUsage: vi.fn() }));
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
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('storage on the selected daemon', () => {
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
