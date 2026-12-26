import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ContainerSpec } from '../driver.js';
import { DRIVER_LABELS } from '../driver.js';

const engine = vi.hoisted(() => ({
  inspectImage: vi.fn(),
  pull: vi.fn(),
  list: vi.fn(),
  inspect: vi.fn(),
  remove: vi.fn(),
  create: vi.fn(),
}));
vi.mock('dockerode', () => ({
  default: class {
    pull = engine.pull;
    listContainers = engine.list;
    createContainer = engine.create;
    getImage = (image: string) => ({ inspect: () => engine.inspectImage(image) });
    getContainer = () => ({ inspect: engine.inspect, remove: engine.remove });
  },
}));

const pin = 'sha256:' + 'a'.repeat(64);
const nodeId = 'nod_test';
const serverId = 'srv_local';
const path = '/home/steam/cs2-dedicated';
const entry = {
  User: '1001:1001',
  WorkingDir: '/home/steam',
  Cmd: ['bash', 'entry.sh'],
  Entrypoint: null,
  Env: ['STEAMAPPDIR=' + path, 'STEAMAPPID=730'],
  Volumes: null,
};

async function fixture() {
  const { DockerDriver } = await import('../docker.js');
  const { serverDataDir } = await import('../../lib/paths.js');
  const { getBlueprint, buildEnvironment } = await import('../../services/blueprints.js');
  const driver = new DockerDriver({ nodeId, endpoint: '/tmp/mock-docker.sock' });
  const blueprint = getBlueprint('counter-strike-2');
  const server = {
    id: serverId,
    name: 'test',
    allocations: [],
    limits: { memoryMb: 4096, cpuCores: 2 },
  };
  const env = buildEnvironment(
    blueprint,
    {
      PLATTER_CS2_IMAGE_ID: 'ignored:latest',
      STEAMAPPDIR: '/wrong',
      CS2_LAN: 'true',
      STEAMAPPVALIDATE: 'true',
    },
    server,
  );
  const spec: ContainerSpec = {
    serverId,
    name: server.name,
    env,
    ports: [],
    image: blueprint.image,
    labels: {
      [DRIVER_LABELS.nodeId]: nodeId,
      [DRIVER_LABELS.serverId]: serverId,
      [DRIVER_LABELS.blueprint]: blueprint.key,
    },
    interactive: false,
    command: blueprint.command,
    limits: { ...server.limits, swapMb: 0, ioWeight: 500, pidsLimit: 256 },
    dataPath: blueprint.dataPath,
    dataHostPath: serverDataDir(serverId),
  };
  engine.list.mockResolvedValue([{ Id: 'previous' }]);
  engine.inspect.mockResolvedValue({
    Config: { Labels: { [DRIVER_LABELS.dataPath]: path } },
    Mounts: [{ Type: 'bind', Source: spec.dataHostPath, Destination: path }],
  });
  engine.create.mockResolvedValue({ id: 'next' });
  return { driver, spec };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('PLATTER_CS2_IMAGE_ID', pin);
  vi.spyOn(process, 'getuid').mockReturnValue(1001);
  vi.spyOn(process, 'getgid').mockReturnValue(1001);
  engine.inspectImage.mockResolvedValue({ Id: pin, Config: entry });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it('keeps the local image across install and replacement and converts only CS2 flags', async () => {
  const { driver, spec } = await fixture();
  expect(spec.image).toBe(pin);
  expect(spec.env).toMatchObject({
    CS2_LAN: '1',
    CS2_SERVER_HIBERNATE: '1',
    CS2_CHEATS: '0',
    TV_ENABLE: '0',
    STEAMAPPVALIDATE: '1',
    CS2_PORT: '27015',
    TV_PORT: '27020',
  });
  expect(spec.env).not.toHaveProperty('PLATTER_CS2_IMAGE_ID');
  expect(spec.env).not.toHaveProperty('STEAMAPPDIR');
  await driver.pullImage(pin);
  expect(await driver.recreate(spec)).toBe('next');
  expect(engine.inspectImage).toHaveBeenCalledWith(pin);
  expect(engine.remove).toHaveBeenCalledWith({ force: false, v: false });
  expect(engine.create).toHaveBeenCalledWith(expect.objectContaining({ Image: pin }));
  expect(engine.pull).not.toHaveBeenCalled();
});

it('retains the stock launcher on UID 1000 without a deployment override', async () => {
  vi.stubEnv('PLATTER_CS2_IMAGE_ID', '');
  vi.spyOn(process, 'getuid').mockReturnValue(1000);
  const { driver, spec } = await fixture();
  expect(spec.image).toBe('joedwards32/cs2:4.0.1');
  await driver.create(spec);
  expect(engine.inspectImage).toHaveBeenCalledWith(spec.image);
});

it.each([
  'identity',
  'user',
  'uid',
  'path',
  'app',
  'command',
  'mount',
  'missing',
  'server',
  'blueprint',
  'fallback',
])(
  'rejects an invalid local setup (%s) before removing a stopped container or pulling an alternative',
  async (kind) => {
    const { driver, spec } = await fixture();
    const image = { Id: pin, Config: { ...entry } };
    switch (kind) {
      case 'identity':
        image.Id = 'sha256:' + 'b'.repeat(64);
        break;
      case 'user':
        image.Config.User = '1001:1000';
        break;
      case 'uid':
        vi.spyOn(process, 'getuid').mockReturnValue(0);
        image.Config.User = '0:1001';
        break;
      case 'path':
        image.Config.Env = ['STEAMAPPDIR=/other', 'STEAMAPPID=730'];
        break;
      case 'app':
        image.Config.Env = ['STEAMAPPDIR=' + path, 'STEAMAPPID=999'];
        break;
      case 'command':
        image.Config.Cmd = ['bash', 'different.sh'];
        break;
      case 'mount':
        Object.assign(image.Config, { Volumes: { [path + '/nested']: {} } });
        break;
      case 'missing':
        engine.inspectImage.mockRejectedValueOnce(
          Object.assign(new Error('PRIVATE daemon output'), { statusCode: 404 }),
        );
        break;
      case 'server':
        spec.labels[DRIVER_LABELS.serverId] = 'srv_elsewhere';
        break;
      case 'blueprint':
        spec.labels[DRIVER_LABELS.blueprint] = 'rust';
        break;
      case 'fallback':
        spec.image = 'joedwards32/cs2:4.0.1';
        break;
    }
    engine.inspectImage.mockResolvedValue(image);
    await expect(driver.recreate(spec)).rejects.toMatchObject({
      code: 'invalid_state',
      message: expect.not.stringContaining('PRIVATE'),
    });
    expect(engine.remove).not.toHaveBeenCalled();
    expect(engine.create).not.toHaveBeenCalled();
    expect(engine.pull).not.toHaveBeenCalled();
  },
);

it('fails installation if the local image is gone without requesting a registry pull', async () => {
  const { driver } = await fixture();
  engine.inspectImage.mockRejectedValue(
    Object.assign(new Error('PRIVATE daemon response'), { statusCode: 404 }),
  );
  await expect(driver.pullImage(pin)).rejects.toMatchObject({
    code: 'invalid_state',
    message: expect.stringMatching(/^Docker could not inspect PLATTER_CS2_IMAGE_ID\./),
  });
  expect(engine.pull).not.toHaveBeenCalled();
});

it('rejects a registry reference before serving and never prints its value', async () => {
  vi.stubEnv('PLATTER_CS2_IMAGE_ID', 'example.invalid/PRIVATE:latest');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await expect(import('../../config.js')).rejects.toThrow('Invalid environment configuration');
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('PLATTER_CS2_IMAGE_ID'));
  expect(stderr.mock.calls.flat().join('')).not.toContain('PRIVATE');
});
