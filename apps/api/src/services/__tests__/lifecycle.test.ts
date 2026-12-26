import { link, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import {
  PlatterError,
  blueprintSchema,
  createServerRequestSchema,
  type Blueprint,
} from '@platter/shared';
import { createPackActor } from '../../test/pack-actor.js';
import { testPaths } from '../../test/setup.js';
import { Deferred, withTimeout } from '../../lib/async.js';
import type { MockDriver } from '../../orchestration/mock.js';
import type * as Blueprints from '../blueprints.js';

/**
 * The state machine, end to end, against `MockDriver`.
 *
 * These are not unit tests around a stub: the driver simulates real container state, the
 * database is a real SQLite file with the shipped schema, and the log hub is the same one
 * the console socket uses. The only thing that is faked is the blueprint catalogue, which
 * belongs to another module.
 */

const dataDir = path.join(testPaths.workdir, 'data');

const catalogue = vi.hoisted(() => new Map<string, unknown>());

/**
 * Only the lookup is replaced. Environment composition and template rendering stay the
 * real implementations, because they are exactly the parts of an install worth testing.
 */
vi.mock('../blueprints.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Blueprints>();
  return {
    ...actual,
    getBlueprint: (key: string): unknown => catalogue.get(key) ?? actual.getBlueprint(key),
  };
});

// Imported after the environment is set: `config` reads it once, at module load.
const { prisma } = await import('../../db.js');
const { getDriver, resetDrivers } = await import('../../orchestration/registry.js');
const { getLogHub, resetLogHubs } = await import('../../orchestration/log-buffer.js');
const { isMockDriver } = await import('../../orchestration/mock.js');
const lifecycle = await import('../lifecycle.js');
const { createServer, stageModrinthPack, updateServer } = await import('../servers.js');

const NODE_ID = 'nod_test';
const OWNER_ID = 'usr_test';
const SERVER_ID = 'srv_test';

/**
 * Two blueprints: one that cannot say when it is ready (so a start resolves straight to
 * `running`), and one that can (so the boot watcher has something to wait for).
 */
function makeBlueprint(overrides: Record<string, unknown> = {}): Blueprint {
  return blueprintSchema.parse({
    key: 'test-game',
    name: 'Test Game',
    game: 'Test',
    image: 'example/test:1',
    icon: { monogram: 'TG', hue: 200 },
    minMemoryMb: 512,
    recommendedMemoryMb: 1024,
    minDiskMb: 512,
    ports: [{ name: 'game', label: 'Game', containerPort: 25565, protocol: 'tcp', primary: true }],
    variables: [
      { key: 'MOTD', label: 'Message of the day', type: 'string', default: 'Hello' },
      { key: 'MAX_PLAYERS', label: 'Player slots', type: 'number', default: 20 },
      { key: 'RCON_PASSWORD', label: 'RCON password', type: 'password' },
    ],
    files: [
      {
        path: 'server.properties',
        template: 'motd={{MOTD}}\nmax-players={{MAX_PLAYERS}}\nrcon.password={{RCON_PASSWORD}}\n',
        format: 'properties',
      },
    ],
    stop: { strategy: 'signal', signal: 'SIGTERM', timeoutSeconds: 5 },
    ...overrides,
  });
}

const INSTANT = makeBlueprint();
const WATCHED = makeBlueprint({
  key: 'watched-game',
  // The line MockDriver prints once its simulated boot finishes.
  signals: { ready: ['Done \\('], crash: [], playerJoin: [], playerLeave: [] },
});
/** Declares a crash pattern, so the run watcher has something fatal to react to. */
const CRASHY = makeBlueprint({
  key: 'crashy-game',
  signals: { ready: [], crash: ['FATAL'], playerJoin: [], playerLeave: [] },
});
/**
 * Stops with a console command the mock does not honour, so `stopInternal` sits in its
 * exit poll for the full timeout. That is the window a kill has to land in.
 */
const SLOW_STOP = makeBlueprint({
  key: 'slow-stop-game',
  stop: { strategy: 'command', command: 'wind-down', signal: 'SIGTERM', timeoutSeconds: 3 },
});

catalogue.set(INSTANT.key, INSTANT);
catalogue.set(WATCHED.key, WATCHED);
catalogue.set(CRASHY.key, CRASHY);
catalogue.set(SLOW_STOP.key, SLOW_STOP);

interface SeedOptions {
  blueprintKey?: string;
  autoStart?: boolean;
  autoRestart?: boolean;
  status?: string;
  id?: string;
  /** Distinct per server: the allocation table is unique on (node, ip, port, protocol). */
  hostPort?: number;
}

async function seed(options: SeedOptions = {}): Promise<string> {
  const id = options.id ?? SERVER_ID;
  await prisma.server.create({
    data: {
      id,
      name: 'Test Server',
      blueprintKey: options.blueprintKey ?? INSTANT.key,
      nodeId: NODE_ID,
      ownerId: OWNER_ID,
      status: options.status ?? 'provisioning',
      memoryMb: 1024,
      diskMb: 2048,
      cpuCores: 0,
      variables: JSON.stringify({ MOTD: 'A test server' }),
      autoStart: options.autoStart ?? false,
      autoRestart: options.autoRestart ?? true,
    },
  });
  await prisma.allocation.create({
    data: {
      id: `alc_${id}`,
      nodeId: NODE_ID,
      hostIp: '0.0.0.0',
      hostPort: options.hostPort ?? 25000,
      protocol: 'tcp',
      serverId: id,
      portName: 'game',
      primary: true,
    },
  });
  return id;
}

async function statusOf(serverId = SERVER_ID): Promise<string> {
  const row = await prisma.server.findUnique({ where: { id: serverId } });
  return row?.status ?? 'gone';
}

async function driverFor(): Promise<MockDriver> {
  const driver = await getDriver(NODE_ID);
  if (!isMockDriver(driver)) throw new Error('expected the mock driver');
  return driver;
}

async function waitForStatus(
  expected: string,
  serverId = SERVER_ID,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await statusOf(serverId)) === expected) return;
    if (Date.now() > deadline) {
      throw new Error(`status stayed at ${await statusOf(serverId)}, expected ${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function caught(promise: Promise<unknown>): Promise<PlatterError> {
  const error = await promise.then(() => null).catch((reason: unknown) => reason);
  if (!(error instanceof PlatterError))
    throw new Error(`expected a PlatterError, got ${String(error)}`);
  return error;
}

let packActor: Awaited<ReturnType<typeof createPackActor>>;
beforeAll(async () => {
  await prisma.user.create({
    data: {
      id: OWNER_ID,
      email: 'owner@example.com',
      username: 'owner',
      displayName: 'Ada',
      passwordHash: 'x',
    },
  });
  packActor = await createPackActor(OWNER_ID);
});

beforeEach(async () => {
  await prisma.allocation.deleteMany();
  await prisma.server.deleteMany();
  await prisma.node.deleteMany();
  await prisma.node.create({
    data: {
      id: NODE_ID,
      name: 'local',
      driver: 'mock',
      endpoint: '/var/run/docker.sock',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25100,
      memoryTotalMb: 16384,
      diskTotalMb: 512000,
      cpuCores: 8,
    },
  });
});

afterEach(async () => {
  lifecycle.resetLifecycleState();
  resetLogHubs();
  resetDrivers();
  await rm(path.join(dataDir, 'servers'), { recursive: true, force: true });
});

afterAll(async () => {
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------

describe('launch storage', () => {
  async function installed(live = false) {
    const bp = makeBlueprint({ key: 'no-config', files: [] });
    catalogue.set(bp.key, bp);
    const id = await seed({ blueprintKey: bp.key, autoStart: live });
    const driver = await driverFor();
    const pull = vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
    await lifecycle.installServer(id);
    const root = lifecycle.serverDataDir(id);
    const replace = vi.spyOn(driver, 'recreate');
    return { id, driver, root, replace, pull };
  }

  it.each(['missing', 'leaf link', 'parent link', 'missing parent', 'file'])(
    'protects a template-free installed game against storage loss (%s)',
    async (kind) => {
      const { id, driver, root, replace } = await installed();
      const previous = path.join(dataDir, 'unavailable-' + kind);
      const entry = kind.includes('parent') ? path.dirname(root) : root;
      await rename(entry, previous);
      if (kind.includes('link')) await symlink(previous, entry);
      if (kind === 'file') await writeFile(entry, 'preserve');
      const probe = vi.spyOn(driver, 'assertDataMount');
      await expect(lifecycle.startServer(id)).rejects.toMatchObject({
        code: 'invalid_state',
        message: expect.stringMatching(/storage/i),
      });
      expect(probe).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(await statusOf(id)).toBe('offline');
      if (kind.startsWith('missing'))
        await expect(stat(entry)).rejects.toMatchObject({ code: 'ENOENT' });
      if (kind === 'file') expect(await readFile(entry, 'utf8')).toBe('preserve');
      if (kind.includes('link')) await rm(entry);
    },
  );

  it('accepts an existing empty game, including after a restore that replaces the directory', async () => {
    const { id, root, replace } = await installed();
    await rename(root, root + '-before-restore');
    await mkdir(root);
    await lifecycle.startServer(id);
    expect(await statusOf(id)).toBe('running');
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it.each(['restartServer', 'reinstallServer'] as const)(
    'protects the live game on missing storage before %s',
    async (method) => {
      const { id, driver, root, replace } = await installed(true);
      await rename(root, root + '-unavailable');
      const stop = vi.spyOn(driver, 'stop');
      await expect(lifecycle[method](id)).rejects.toMatchObject({ code: 'invalid_state' });
      expect(stop).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect((await driver.inspect(id)).running).toBe(true);
    },
  );

  it('rechecks after a slow install pull and refuses retry until the previous game returns', async () => {
    const { id, pull, root, replace } = await installed();
    await writeFile(path.join(root, 'world'), 'original');
    pull.mockImplementationOnce(async () => {
      await rename(root, root + '-missing');
    });
    await expect(lifecycle.reinstallServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(await statusOf(id)).toBe('install_failed');
    await expect(lifecycle.startServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(replace).not.toHaveBeenCalled();
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    await rename(root + '-missing', root);
    await lifecycle.startServer(id);
    expect(await readFile(path.join(root, 'world'), 'utf8')).toBe('original');
    expect(await statusOf(id)).toBe('running');
  });

  it('keeps a confirmed stop offline if storage is swapped mid-restart', async () => {
    const { id, driver, root, replace } = await installed(true);
    const stop = driver.stop.bind(driver);
    vi.spyOn(driver, 'stop').mockImplementationOnce(async (...args) => {
      await stop(...args);
      await rename(root, root + '-held');
      await mkdir(root);
    });
    await expect(lifecycle.restartServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(replace).not.toHaveBeenCalled();
    expect(await statusOf(id)).toBe('offline');
    expect((await driver.inspect(id)).running).toBe(false);
  });

  it('does not write templates into a replacement folder after a mount check', async () => {
    const id = await seed();
    const driver = await driverFor();
    vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
    await lifecycle.installServer(id);
    const root = lifecycle.serverDataDir(id);
    const replace = vi.spyOn(driver, 'recreate');
    vi.spyOn(driver, 'assertDataMount').mockImplementationOnce(async () => {
      await rename(root, root + '-held');
      await mkdir(root);
    });
    await expect(lifecycle.startServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(stat(path.join(root, 'server.properties'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(replace).not.toHaveBeenCalled();
  });

  it('does not launch a replacement that appears during container creation', async () => {
    const { id, root, driver, replace } = await installed();
    const prepared = await driver.inspect(id);
    const launch = vi.spyOn(driver, 'start');
    replace.mockImplementationOnce(async () => {
      await rename(root, root + '-held');
      await mkdir(root);
      return prepared.id ?? 'new-container';
    });
    await expect(lifecycle.startServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(launch).not.toHaveBeenCalled();
    expect(await statusOf(id)).toBe('offline');
  });
});

describe('installServer', () => {
  it('passes the panel identity to PUID images and never asks them to run as root', async () => {
    await seed({ blueprintKey: 'palworld' });
    const driver = await driverFor();
    const recreate = vi.spyOn(driver, 'recreate');
    vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
    if (!process.getuid || !process.getgid) {
      await lifecycle.installServer(SERVER_ID);
      expect(recreate.mock.calls[0]![0].env).not.toHaveProperty('PUID');
      return;
    }
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(1001);
    const gid = vi.spyOn(process, 'getgid').mockReturnValue(1002);
    try {
      await lifecycle.installServer(SERVER_ID);
      expect(recreate.mock.calls[0]![0].env).toMatchObject({ PUID: '1001', PGID: '1002' });
      uid.mockReturnValue(0);
      await lifecycle.installServer(SERVER_ID);
      expect(recreate.mock.calls[1]![0].env).not.toHaveProperty('PUID');
      expect(recreate.mock.calls[1]![0].env).not.toHaveProperty('PGID');
    } finally {
      uid.mockRestore();
      gid.mockRestore();
    }
  });

  it('pulls, renders the blueprint files and leaves the server offline', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);

    const row = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(row?.status).toBe('offline');
    expect(row?.installedAt).not.toBeNull();
    expect(row?.containerId).toBeTruthy();

    const rendered = await readFile(
      path.join(dataDir, 'servers', SERVER_ID, 'server.properties'),
      'utf8',
    );
    expect(rendered).toContain('motd=A test server');
    // A variable the operator did not set falls back to the blueprint's default…
    expect(rendered).toContain('max-players=20');
    // …and one with no value and no default renders empty rather than as a placeholder.
    expect(rendered).toContain('rcon.password=\n');
  });

  it.each(['symlink', 'hardlink'])(
    'refuses an unsafe %s blueprint override before boot',
    async (kind) => {
      await seed({ autoStart: true });
      const root = lifecycle.serverDataDir(SERVER_ID);
      await mkdir(root, { recursive: true });
      const original = path.join(dataDir, 'outside-' + kind);
      await writeFile(original, 'kept');
      const createLink = kind === 'symlink' ? symlink : link;
      await createLink(original, path.join(root, 'server.properties'));
      expect((await caught(lifecycle.installServer(SERVER_ID))).code).toBe('conflict');
      expect(await statusOf()).toBe('install_failed');
      expect((await (await driverFor()).inspect(SERVER_ID)).running).toBe(false);
      expect(await readFile(original, 'utf8')).toBe('kept');
    },
  );

  it('starts the server afterwards when autoStart is on', async () => {
    await seed({ autoStart: true });
    await lifecycle.installServer(SERVER_ID);
    expect(await statusOf()).toBe('running');
  });

  it('is idempotent, and resumes an install that was interrupted', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);
    const first = await prisma.server.findUnique({ where: { id: SERVER_ID } });

    // What a crash mid-install leaves behind: the row says installing, the container is
    // gone, the data directory is not.
    const driver = await driverFor();
    await driver.remove(SERVER_ID);
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'installing' } });

    await lifecycle.installServer(SERVER_ID);

    const second = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(second?.status).toBe('offline');
    expect(second?.containerId).toBeTruthy();
    expect(second?.containerId).not.toBe(first?.containerId);
    expect((await driver.inspect(SERVER_ID)).exists).toBe(true);
  });

  it('keeps a first install retryable if the pre-write runtime inspection fails', async () => {
    await seed();
    const driver = await driverFor();
    driver.failNext('inspect');
    await expect(lifecycle.installServer(SERVER_ID)).rejects.toMatchObject({
      code: 'driver_error',
    });
    expect(await statusOf()).toBe('install_failed');
    await lifecycle.startServer(SERVER_ID);
    expect(await statusOf()).toBe('running');
  });

  it('records a failed install instead of throwing it away', async () => {
    await seed();
    const driver = await driverFor();
    driver.failNext('pullImage', new PlatterError('driver_error', 'registry unreachable'));

    const error = await caught(lifecycle.installServer(SERVER_ID));
    expect(error.code).toBe('driver_error');
    expect(await statusOf()).toBe('install_failed');
  });
});

describe('Factorio world selection', () => {
  async function fixture(overrides: Record<string, string> = {}) {
    const id = await seed({ blueprintKey: 'factorio' });
    const variables = {
      RCON_PASSWORD: 'test-only',
      SAVE_NAME: '_autosave1',
      LOAD_LATEST_SAVE: 'true',
      GENERATE_NEW_SAVE: 'true',
      ...overrides,
    };
    await prisma.server.update({ where: { id }, data: { variables: JSON.stringify(variables) } });
    const root = lifecycle.serverDataDir(id);
    const saves = path.join(root, 'saves');
    const driver = await driverFor();
    vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
    const recreate = vi.spyOn(driver, 'recreate');
    return { root, id, saves, driver, recreate, variables };
  }

  it('uses uploaded saves for install and boot without changing future generation preferences', async () => {
    const { saves, id, recreate, variables } = await fixture();
    await mkdir(saves, { recursive: true });
    await writeFile(path.join(saves, 'factory.zip'), 'original');
    await lifecycle.startServer(id);
    expect(recreate).toHaveBeenCalledTimes(2);
    for (const [spec] of recreate.mock.calls) {
      expect(spec.env).toMatchObject({ GENERATE_NEW_SAVE: 'false', LOAD_LATEST_SAVE: 'true' });
    }
    expect((await prisma.server.findUniqueOrThrow({ where: { id } })).variables).toEqual(
      JSON.stringify(variables),
    );
    expect(await readFile(path.join(saves, 'factory.zip'), 'utf8')).toBe('original');
  });

  it('can start an empty world and checks again if a save was uploaded after install', async () => {
    const { id, saves, recreate, driver } = await fixture();
    await lifecycle.installServer(id);
    expect(recreate.mock.calls[0]?.[0].env['GENERATE_NEW_SAVE']).toBe('true');
    await mkdir(saves, { recursive: true });
    await writeFile(path.join(saves, 'upload.zip'), 'loaded');
    const { withDataEdit } = await import('../../lib/restore-guard.js');
    await withDataEdit(id, async () => {
      await expect(lifecycle.startServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
    });
    expect(recreate).toHaveBeenCalledTimes(1);
    const start = driver.start.bind(driver);
    vi.spyOn(driver, 'start').mockImplementationOnce(async (serverId) => {
      await expect(withDataEdit(id, async () => undefined)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      return start(serverId);
    });
    await lifecycle.startServer(id);
    expect(recreate.mock.calls[1]?.[0].env['GENERATE_NEW_SAVE']).toBe('false');
    await withDataEdit(id, async () => undefined);
  });

  it.each([
    ['a disabled first save', { GENERATE_NEW_SAVE: 'false' }, null, 'conflict'],
    [
      'a mistyped name',
      { SAVE_NAME: 'Factor', LOAD_LATEST_SAVE: 'false' },
      'Factory.zip',
      'conflict',
    ],
    ['an old unsafe setting', { SAVE_NAME: '../old' }, null, 'bad_request'],
    ['an interrupted save', {}, 'local.tmp.zip', 'conflict'],
  ] as const)(
    'refuses %s before rendering or replacing files',
    async (_case, settings, file, code) => {
      const { id, root, saves, recreate } = await fixture(settings);
      const config = path.join(root, 'config', 'server-settings.json');
      await mkdir(path.dirname(config), { recursive: true });
      await writeFile(config, 'keep existing settings');
      if (file) {
        await mkdir(saves, { recursive: true });
        await writeFile(path.join(saves, file), 'keep existing save');
      }
      await expect(lifecycle.startServer(id)).rejects.toMatchObject({ code });
      expect(recreate).not.toHaveBeenCalled();
      expect(await readFile(config, 'utf8')).toBe('keep existing settings');
      if (file) expect(await readFile(path.join(saves, file), 'utf8')).toBe('keep existing save');
    },
  );

  it('keeps a running game online when restart would discard an interrupted world', async () => {
    const { id, saves, driver, recreate } = await fixture();
    await lifecycle.startServer(id);
    getLogHub(id).append({ stream: 'stdout', content: 'Hosting game at IP ADDR' });
    await waitForStatus('running');
    await mkdir(saves, { recursive: true });
    await writeFile(path.join(saves, 'keep.tmp.zip'), 'interrupted');
    const stop = vi.spyOn(driver, 'stop');
    recreate.mockClear();
    await expect(lifecycle.restartServer(id)).rejects.toMatchObject({ code: 'conflict' });
    await expect(lifecycle.reinstallServer(id)).rejects.toMatchObject({ code: 'conflict' });
    expect(stop).not.toHaveBeenCalled();
    expect(recreate).not.toHaveBeenCalled();
    expect(await statusOf(id)).toBe('running');
  });
});

describe('game console capabilities', () => {
  it('signals the Zomboid wrapper once and refuses direct commands including scheduled ones', async () => {
    await seed({ blueprintKey: 'project-zomboid', autoStart: true });
    const driver = await driverFor();
    const create = vi.spyOn(driver, 'recreate');
    const write = vi.spyOn(driver, 'writeStdin');
    const signal = vi.spyOn(driver, 'stop');
    await lifecycle.installServer(SERVER_ID);
    getLogHub(SERVER_ID).append({ stream: 'stdout', content: 'SERVER STARTED' });
    await waitForStatus('running');
    expect(create.mock.calls[0]![0].interactive).toBe(false);
    await expect(lifecycle.sendCommand(SERVER_ID, 'players')).rejects.toMatchObject({
      code: 'invalid_state',
    });
    await lifecycle.stopServer(SERVER_ID);
    expect(signal).toHaveBeenCalledExactlyOnceWith(SERVER_ID, {
      signal: 'SIGTERM',
      timeoutSeconds: 120,
    });
    expect(write).not.toHaveBeenCalled();
    expect(await statusOf()).toBe('offline');
  });
});

describe('power actions', () => {
  beforeEach(async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);
  });

  it('runs the full start, command, stop cycle', async () => {
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('running');

    const driver = await driverFor();
    await lifecycle.sendCommand(SERVER_ID, 'say hello', OWNER_ID);
    expect(driver.stdinWrites).toEqual([{ serverId: SERVER_ID, line: 'say hello' }]);

    await lifecycle.stopServer(SERVER_ID, OWNER_ID);
    const row = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(row?.status).toBe('offline');
    expect(row?.lastExitCode).toBe(0);
    expect(row?.startedAt).toBeNull();
    expect((await driver.inspect(SERVER_ID)).running).toBe(false);
  });

  it.each(['stop', 'restart', 'reinstall', 'kill'] as const)(
    'keeps a live container out of offline and replacement after an unconfirmed %s',
    async (action) => {
      await lifecycle.startServer(SERVER_ID);
      const driver = await driverFor();
      const stop = vi.spyOn(driver, 'stop');
      const kill = vi.spyOn(driver, 'kill');
      if (action === 'kill') kill.mockResolvedValueOnce(undefined);
      else stop.mockResolvedValueOnce(undefined);
      const replace = vi.spyOn(driver, 'recreate');
      const pull = vi.spyOn(driver, 'pullImage');
      const failure = await caught(
        action === 'reinstall'
          ? lifecycle.reinstallServer(SERVER_ID)
          : lifecycle.performPowerAction(SERVER_ID, action),
      );
      expect(failure).toMatchObject({ code: 'driver_error', retryable: false });
      expect(failure.message).toMatch(/stop/i);
      await lifecycle.superviseOnce();
      expect(await statusOf()).toBe('stopping');
      expect((await driver.inspect(SERVER_ID)).running).toBe(true);
      await lifecycle.reconcile();
      expect(await statusOf()).toBe('stopping');
      await expect(lifecycle.reinstallServer(SERVER_ID)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      expect(kill).toHaveBeenCalledTimes(action === 'kill' ? 1 : 0);
      expect(replace).not.toHaveBeenCalled();
      expect(pull).not.toHaveBeenCalled();
      await driver.stop(SERVER_ID, { signal: 'SIGTERM', timeoutSeconds: 2 });
      await lifecycle.superviseOnce();
      expect(await statusOf()).toBe('offline');
    },
  );

  it('does not rewrite files or replace a container started outside the panel', async () => {
    const driver = await driverFor();
    await driver.start(SERVER_ID);
    const replace = vi.spyOn(driver, 'recreate');
    const pull = vi.spyOn(driver, 'pullImage');
    await expect(lifecycle.reinstallServer(SERVER_ID)).rejects.toMatchObject({
      code: 'invalid_state',
    });
    await expect(lifecycle.startServer(SERVER_ID)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(replace).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
    expect((await driver.inspect(SERVER_ID)).running).toBe(true);
  });

  it('does not replay a restart after losing contact while checking its stop', async () => {
    await lifecycle.startServer(SERVER_ID);
    const driver = await driverFor();
    const stop = driver.stop.bind(driver);
    vi.spyOn(driver, 'stop').mockImplementationOnce(async (...args) => {
      await stop(...args);
      driver.failNext('inspect');
    });
    const recreate = vi.spyOn(driver, 'recreate');
    await prisma.server.update({ where: { id: SERVER_ID }, data: { autoStart: true } });
    await expect(lifecycle.restartServer(SERVER_ID)).rejects.toMatchObject({
      code: 'driver_error',
      retryable: false,
    });
    expect(await statusOf()).toBe('stopping');
    expect((await lifecycle.reconcile()).started).toBe(0);
    await lifecycle.superviseOnce();
    expect(recreate).not.toHaveBeenCalled();
    expect(await statusOf()).toBe('offline');
  });

  it('does not treat a restarting runtime as stopped between attempts', async () => {
    await lifecycle.startServer(SERVER_ID);
    const driver = await driverFor();
    const current = await driver.inspect(SERVER_ID);
    vi.spyOn(driver, 'inspect').mockResolvedValue({
      ...current,
      state: 'restarting',
      restarting: true,
      running: false,
    });
    const stop = vi.spyOn(driver, 'stop');
    await expect(lifecycle.stopServer(SERVER_ID)).rejects.toMatchObject({ code: 'driver_error' });
    expect(stop).toHaveBeenCalledTimes(1);
    await lifecycle.superviseOnce();
    expect(await statusOf()).toBe('stopping');
  });

  it('rejects an action the shared table does not allow, naming the status', async () => {
    // Offline: stop, restart and kill are all illegal.
    for (const action of ['stop', 'restart', 'kill'] as const) {
      const error = await caught(lifecycle.performPowerAction(SERVER_ID, action, OWNER_ID));
      expect(error.code).toBe('invalid_state');
      expect(error.message).toContain('offline');
    }

    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    const error = await caught(lifecycle.performPowerAction(SERVER_ID, 'start', OWNER_ID));
    expect(error.code).toBe('invalid_state');
    expect(error.message).toContain('running');
  });

  it('refuses console input unless the server is running', async () => {
    const error = await caught(lifecycle.sendCommand(SERVER_ID, 'say hello', OWNER_ID));
    expect(error.code).toBe('invalid_state');

    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    const multiline = await caught(
      lifecycle.sendCommand(SERVER_ID, 'say hi\nop someone', OWNER_ID),
    );
    expect(multiline.code).toBe('bad_request');
  });

  it('restarts a running server', async () => {
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    await lifecycle.restartServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('running');
    expect((await (await driverFor()).inspect(SERVER_ID)).running).toBe(true);
  });

  it('kills a running server without waiting for a graceful stop', async () => {
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    await lifecycle.killServer(SERVER_ID, OWNER_ID);

    const row = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(row?.status).toBe('offline');
    expect(row?.lastExitCode).toBe(137);
  });
});

describe('a server created without starting it', () => {
  it('installs and boots on the first start, rather than being stuck forever', async () => {
    // Also support older provisioning rows that predate creation of a
    // working directory before the first install.
    await seed({ status: 'provisioning' });

    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    const row = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(row?.status).toBe('running');
    expect(row?.installedAt).not.toBeNull();
  });
});

describe('Modrinth pack lifecycle', () => {
  const app = Fastify({ logger: false });
  const owner = { id: OWNER_ID, role: 'owner' } as const;
  const pin = {
    projectId: 'Pack2026',
    versionId: 'First123',
    gameVersion: '1.21.1',
    loader: 'fabric',
  };
  const next = { ...pin, versionId: 'Next1234' };
  const request = createServerRequestSchema.parse({
    name: 'Test pack',
    blueprintKey: 'minecraft-java',
    variables: {
      TYPE: 'MODRINTH',
      EULA: 'true',
      RCON_PASSWORD: 'unchanged',
      MODRINTH_MODPACK: 'submitted-slug',
      MODRINTH_VERSION: 'latest',
      MODRINTH_LOADER: 'forge',
      MODRINTH_FORCE_SYNCHRONIZE: 'true',
    },
    autoStart: false,
    startOnCreate: false,
  });
  const row = (id: string) => prisma.server.findUniqueOrThrow({ where: { id } });
  const create = () => createServer(request, owner, app.log, pin);

  afterAll(() => app.close());

  it('records readiness only on the right boot and resets it across restart and rollback', async () => {
    const { id } = await create();
    const saved = async () => JSON.parse((await row(id)).modpackBoot!);
    expect(await saved()).toMatchObject({ state: 'staged' });
    const driver = await driverFor();
    driver.failNext('start');
    await expect(lifecycle.startServer(id)).rejects.toThrow();
    expect(await saved()).toMatchObject({ state: 'attempted' });
    await lifecycle.startServer(id);
    const first = await saved();
    const state = await driver.inspect(id);
    const boot = { id: state.id!, startedAt: state.startedAt! };
    const hub = getLogHub(id);
    const loader = '[main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader 0.16.1';
    hub.append({ stream: 'stdout', content: loader, boot });
    expect(await saved()).toEqual(first);
    hub.append({
      stream: 'stdout',
      content: '[Server thread/INFO]: Done (3.0s)! For help, type "help"',
      boot,
    });
    await waitForStatus('running', id);
    const ready = await saved();
    expect(ready).toMatchObject({
      state: 'ready',
      loader: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    hub.append({ stream: 'stdout', content: loader.replace('0.16.1', '0.16.2'), boot });
    expect(await saved()).toEqual(ready);
    // Keep this a silent exit so only the supervisor owns the crash.
    driver.crash(id, { exitCode: 1, message: 'Process exited' });
    const now = Date.now();
    await lifecycle.superviseOnce(now);
    expect(await statusOf(id)).toBe('crashed');
    expect(await saved()).toEqual(ready);
    await lifecycle.superviseOnce(now + 6000);
    expect(await statusOf(id)).toBe('starting');
    expect(await saved()).toMatchObject({ state: 'attempted' });
    expect((await saved()).container).not.toBe(first.container);
    await lifecycle.killServer(id);
    await stageModrinthPack(await row(id), next, app.log, packActor);
    await stageModrinthPack(await row(id), pin, app.log, packActor);
    expect(await saved()).toMatchObject({ state: 'staged' });
  });

  it('retains readiness across panel restarts only with a current Minecraft probe', async () => {
    const { id } = await create();
    await lifecycle.startServer(id);
    const driver = await driverFor();
    const state = await driver.inspect(id);
    lifecycle.resetLifecycleState();
    resetLogHubs();
    vi.spyOn(driver, 'inspect').mockResolvedValue({
      ...state,
      minecraftResponding: true,
      minecraftProbeSinceBoot: true,
    });
    await lifecycle.reconcile();
    expect(JSON.parse((await row(id)).modpackBoot!)).toMatchObject({
      state: 'ready',
      loader: null,
    });
  });

  it('pauses on the third confirmed OOM during slow pack boots and permits a manual start', async () => {
    const { id } = await create();
    const driver = await driverFor();
    await lifecycle.startServer(id);
    let now = Date.now();
    for (let run = 1; run <= 3; run += 1) {
      expect(await statusOf(id)).toBe('starting');
      // The mock clock never declares readiness. Wall time alone must
      // not turn a slow download into a successful recovery.
      await lifecycle.superviseOnce(now + 10_000);
      await lifecycle.superviseOnce(now + 300_000);
      driver.crash(id, { exitCode: 137, oom: true, message: 'Killed' });
      await lifecycle.superviseOnce(now + 310_000);
      expect(await statusOf(id)).toBe('crashed');
      now += 340_000;
      await lifecycle.superviseOnce(now);
    }
    await lifecycle.superviseOnce(now + 600_000);
    expect(await statusOf(id)).toBe('crashed');
    const lines = getLogHub(id)
      .backlog()
      .map((line) => line.content)
      .join('\n');
    expect(lines).toContain('available host memory');
    expect(lines).toContain('ran out of memory 3 times');
    expect(lines).toContain('Automatic restarts are off');
    await lifecycle.startServer(id, OWNER_ID);
    expect(await statusOf(id)).toBe('starting');
    driver.crash(id, { exitCode: 137, oom: true, message: 'Killed' });
    await lifecycle.superviseOnce(now + 610_000);
    await lifecycle.superviseOnce(now + 615_000);
    expect(await statusOf(id)).toBe('starting');
  });

  it('keeps waiting for a slow pack past five minutes and accepts a late ready line', async () => {
    const { id } = await create();
    await lifecycle.installServer(id);
    expect(
      getLogHub(id)
        .backlog()
        .map((line) => line.content),
    ).toContainEqual(expect.stringContaining('The pack installs when the server starts.'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await lifecycle.startServer(id);
      vi.advanceTimersByTime(300_000);
      await lifecycle.withServerLock(id, async () => {});
      expect(await statusOf(id)).toBe('starting');
      expect(
        getLogHub(id)
          .backlog()
          .map((line) => line.content),
      ).toContainEqual(expect.stringContaining('Still waiting for Minecraft'));
    } finally {
      vi.useRealTimers();
    }
    (await driverFor()).advance(5000);
    await waitForStatus('running', id);
  });

  it.each(['logs', 'health', 'healthy at reboot', 'replayed log'])(
    'resumes a pack boot on panel restart via %s',
    async (signal) => {
      const { id } = await create();
      await lifecycle.startServer(id);
      const driver = await driverFor();
      const state = await driver.inspect(id);
      lifecycle.resetLifecycleState();
      resetLogHubs();
      if (signal === 'replayed log') {
        await prisma.server.update({ where: { id }, data: { containerId: null } });
        driver.advance(5000);
      }
      let responding = signal === 'healthy at reboot';
      vi.spyOn(driver, 'inspect').mockImplementation(async () => ({
        ...state,
        minecraftResponding: responding,
      }));
      await lifecycle.reconcile();
      if (!responding && signal !== 'replayed log') {
        await lifecycle.superviseOnce();
        expect(await statusOf(id)).toBe('starting');
        if (signal === 'logs') driver.advance(5000);
        else {
          responding = true;
          await lifecycle.superviseOnce();
        }
      }
      await waitForStatus('running', id);
      expect((await row(id)).containerId).toBe(state.id);
      const hub = getLogHub(id);
      const messages = () =>
        hub
          .backlog()
          .filter((line) => line.stream === 'system' && line.content.includes(' is ready.'));
      const before = messages().length;
      expect(before).toBe(signal === 'healthy at reboot' ? 0 : 1);
      hub.append({
        stream: 'stdout',
        content: '[Server thread/INFO]: Done (3.0s)! For help, type "help"',
      });
      await lifecycle.withServerLock(id, async () => {});
      expect(messages()).toHaveLength(before);
    },
  );

  it.each(['tracker first', 'lifecycle first'])(
    'resumes live-only Minecraft crash monitoring after reboot with %s',
    async (order) => {
      const { syncPlayerTrackers, resetPlayerState } = await import('../players.js');
      const { id } = await create();
      await lifecycle.startServer(id);
      const driver = await driverFor();
      driver.advance(5000);
      await waitForStatus('running', id);
      lifecycle.resetLifecycleState();
      resetLogHubs();
      // The same container can be restarted while the panel is offline.
      // Its older fatal line must not kill the new, healthy process.
      driver.crash(id);
      await driver.start(id);
      driver.advance(5000);
      const logs = vi.spyOn(driver, 'streamLogs');
      const hub = getLogHub(id);
      try {
        if (order === 'tracker first') await syncPlayerTrackers();
        await lifecycle.reconcile();
        await syncPlayerTrackers();
        await lifecycle.reconcile();
        expect(logs).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ tail: 0 }));
        expect(hub.subscriberCount).toBe(2);
        expect(hub.backlog().some((line) => line.stream !== 'system')).toBe(false);
        hub.append({
          stream: 'stdout',
          content: '[Server thread/INFO]: <Alex> java.lang.OutOfMemoryError',
        });
        hub.append({
          stream: 'stdout',
          content: '[12:00:00 ERROR]: [Plugin] Encountered an unexpected exception',
        });
        await lifecycle.withServerLock(id, async () => {});
        expect(await statusOf(id)).toBe('running');
        resetPlayerState();
        expect(hub.subscriberCount).toBe(1);
        expect(hub.attached).toBe(true);
        hub.append({
          stream: 'stderr',
          content: '[Server thread/ERROR]: Encountered an unexpected exception',
        });
        await waitForStatus('crashed', id);
        expect((await driver.inspect(id)).running).toBe(false);
        expect(hub.subscriberCount).toBe(0);
      } finally {
        logs.mockRestore();
        resetPlayerState();
      }
    },
  );

  it('can stop a pending pack without a later signal promoting it', async () => {
    const { id } = await create();
    await lifecycle.startServer(id);
    lifecycle.resetLifecycleState();
    resetLogHubs();
    await lifecycle.reconcile();
    const hub = getLogHub(id);
    expect(await statusOf(id)).toBe('starting');
    await lifecycle.stopServer(id);
    hub.append({
      stream: 'stdout',
      content: '[Server thread/INFO]: Done (1.2s)! For help, type "help"',
    });
    await lifecycle.withServerLock(id, async () => {});
    expect(await statusOf(id)).toBe('offline');
    expect(hub.backlog().some((line) => line.content.includes(' is ready.'))).toBe(false);
  });

  it('reinstalls a running pack without discarding the configured pin or the world', async () => {
    const { id } = await create();
    const driver = await driverFor();
    await lifecycle.startServer(id);
    driver.advance(5000);
    await waitForStatus('running', id);
    const before = await row(id);
    const world = path.join(lifecycle.serverDataDir(id), 'world.dat');
    await writeFile(world, 'world data');
    await lifecycle.reinstallServer(id);
    const after = await row(id);
    expect(after.containerId).not.toBe(before.containerId);
    expect(after.variables).toBe(before.variables);
    expect(await readFile(world, 'utf8')).toBe('world data');
    expect(driver.stdinWrites).toContainEqual({ serverId: id, line: 'stop' });
  });

  it('requires a verified pin on create and cannot activate pack fields under another type', async () => {
    await expect(createServer(request, owner, app.log)).rejects.toMatchObject({
      code: 'forbidden',
    });
    const other = { ...request, variables: { ...request.variables, TYPE: 'PAPER' } };
    await expect(createServer(other, owner, app.log, pin)).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(createServer(other, owner, app.log)).rejects.toMatchObject({
      code: 'bad_request',
    });
    for (const invalid of [
      { versionId: 'latest' },
      { loader: '' },
      { gameVersion: 'LATEST' },
      { projectId: '../local' },
    ]) {
      await expect(
        createServer(request, owner, app.log, { ...pin, ...invalid }),
      ).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(await prisma.server.count()).toBe(0);
    expect(await prisma.allocation.count()).toBe(0);
  });

  it('stages only the reviewed pin and carries it through a real start, with the world and secrets intact', async () => {
    const created = await create();
    expect(created.variables).toMatchObject({
      TYPE: 'MODRINTH',
      VERSION: pin.gameVersion,
      MODRINTH_MODPACK: pin.projectId,
      MODRINTH_VERSION: pin.versionId,
      MODRINTH_LOADER: pin.loader,
      RCON_PASSWORD: '[redacted]',
    });
    expect(created.variables).not.toHaveProperty('MODRINTH_FORCE_SYNCHRONIZE');
    const { id } = created;
    await lifecycle.installServer(id);
    const driver = await driverFor();
    const recreate = vi.spyOn(driver, 'recreate');
    const before = await row(id);
    const save = path.join(lifecycle.serverDataDir(id), 'level.dat');
    await writeFile(save, 'operator world');
    await stageModrinthPack(before, next, app.log, packActor);
    expect(recreate).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: 'offline', containerId: before.containerId });
    await lifecycle.startServer(id);
    expect(recreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        dataHostPath: lifecycle.serverDataDir(id),
        dataPath: '/data',
        env: expect.objectContaining({
          TYPE: 'MODRINTH',
          MODRINTH_MODPACK: pin.projectId,
          MODRINTH_VERSION: next.versionId,
          VERSION: pin.gameVersion,
          MODRINTH_LOADER: pin.loader,
          RCON_PASSWORD: 'unchanged',
        }),
      }),
    );
    expect(await readFile(save, 'utf8')).toBe('operator world');
    await expect(stageModrinthPack(await row(id), pin, app.log, packActor)).rejects.toMatchObject({
      code: 'invalid_state',
    });
  });

  it('can return to the previous pin after container replacement fails partway through', async () => {
    const { id } = await create();
    await lifecycle.installServer(id);
    const save = path.join(lifecycle.serverDataDir(id), 'server.properties');
    await writeFile(save, 'manual edits');
    const driver = await driverFor();
    await stageModrinthPack(await row(id), next, app.log, packActor);
    // Docker can lose the old container before the replacement is created.
    const recreate = vi.spyOn(driver, 'recreate').mockImplementationOnce(async () => {
      await driver.remove(id);
      throw new PlatterError('driver_error', 'image unavailable');
    });
    await expect(lifecycle.startServer(id)).rejects.toMatchObject({ code: 'driver_error' });
    expect(await statusOf(id)).toBe('offline');
    await stageModrinthPack(await row(id), pin, app.log, packActor);
    await lifecycle.startServer(id);
    expect(recreate.mock.lastCall?.[0].env['MODRINTH_VERSION']).toBe(pin.versionId);
    expect(await readFile(save, 'utf8')).toBe('manual edits');
    expect((await driver.inspect(id)).running).toBe(true);
  });

  it('pins legacy URLs without changing operator settings or booting the deferred server', async () => {
    const { id } = await create();
    const legacy = await prisma.server.update({
      where: { id },
      data: {
        variables: JSON.stringify({
          TYPE: 'modrinth',
          EULA: 'true',
          MODRINTH_MODPACK: 'https://modrinth.com/modpack/old-pack',
          VERSION: 'LATEST',
          MOTD: 'Old save',
        }),
      },
    });
    await expect(
      updateServer(legacy, { variables: { TYPE: 'PAPER' } }, [], app.log),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await stageModrinthPack(legacy, next, app.log, packActor);
    const staged = await row(id);
    expect(staged.status).toBe('provisioning');
    expect(staged.containerId).toBeNull();
    expect(JSON.parse(staged.variables)).toMatchObject({
      TYPE: 'MODRINTH',
      MODRINTH_MODPACK: pin.projectId,
      MODRINTH_VERSION: next.versionId,
      MODRINTH_LOADER: pin.loader,
      VERSION: pin.gameVersion,
      MOTD: 'Old save',
    });
  });

  it('accepts a replacement after a failed first install and uses it on retry', async () => {
    const driver = await driverFor();
    driver.failNext('pullImage');
    const { id } = await createServer({ ...request, startOnCreate: true }, owner, app.log, pin);
    // Joining the queue waits for the created server's background install to settle.
    expect(await lifecycle.withServerLock(id, () => statusOf(id))).toBe('install_failed');
    const recreate = vi.spyOn(driver, 'recreate');
    await stageModrinthPack(await row(id), next, app.log, packActor);
    expect(recreate).not.toHaveBeenCalled();
    await lifecycle.startServer(id);
    expect(recreate.mock.lastCall?.[0].env['MODRINTH_VERSION']).toBe(next.versionId);
    expect((await driver.inspect(id)).running).toBe(true);
  });

  it.each([
    ['1.12.2', 'forge', '8', '21'],
    ['1.17.1', 'fabric', '16', '8'],
    ['1.20.4', 'neoforge', '17', '16'],
    ['1.20.5', 'quilt', '21', '17'],
    ['26.1', 'fabric', '25', '21'],
  ])(
    'selects the right image for %s %s and blocks incompatible settings',
    async (gameVersion, loader, java, incompatible) => {
      const verified = { ...pin, gameVersion, loader };
      const created = await createServer(request, owner, app.log, verified);
      expect(created.variables['JAVA_VERSION']).toBe(java);
      const server = await row(created.id);
      await expect(
        updateServer(server, { variables: { JAVA_VERSION: incompatible } }, [], app.log),
      ).rejects.toMatchObject({ code: 'validation_failed' });
      const driver = await driverFor();
      const recreate = vi.spyOn(driver, 'recreate');
      await lifecycle.startServer(server.id);
      expect(recreate.mock.lastCall?.[0]).toMatchObject({
        image: `itzg/minecraft-server:2026.8.0-java${java}`,
        env: { VERSION: gameVersion, MODRINTH_LOADER: loader, JAVA_VERSION: java },
      });
    },
  );

  it('repairs old Forge settings without a repin and keeps non-pack defaults', async () => {
    const forge = { ...pin, gameVersion: '1.12.2', loader: 'forge' };
    const created = await createServer(
      { ...request, variables: { ...request.variables, JAVA_VERSION: '21' } },
      owner,
      app.log,
      forge,
    );
    expect(created.variables['JAVA_VERSION']).toBe('8');
    const stored = await row(created.id);
    const legacy = await prisma.server.update({
      where: { id: created.id },
      data: { variables: JSON.stringify({ ...JSON.parse(stored.variables), JAVA_VERSION: '21' }) },
    });
    const repaired = await updateServer(legacy, { variables: { JAVA_VERSION: '8' } }, [], app.log);
    expect(repaired.variables).toMatchObject({
      JAVA_VERSION: '8',
      MODRINTH_VERSION: forge.versionId,
    });
    const paper = await createServer(
      { ...request, variables: { TYPE: 'PAPER', EULA: 'true', VERSION: forge.gameVersion } },
      owner,
      app.log,
    );
    expect(paper.variables['JAVA_VERSION']).toBe('21');
  });

  it('preserves an opted-in newer Java across pack changes and accepts corrections', async () => {
    const verified = { ...pin, gameVersion: '1.20.1' };
    const created = await createServer(
      { ...request, variables: { ...request.variables, JAVA_VERSION: '21' } },
      owner,
      app.log,
      verified,
    );
    expect(created.variables['JAVA_VERSION']).toBe('21');
    const server = await row(created.id);
    await updateServer(server, { variables: { JAVA_VERSION: '25' } }, [], app.log);
    const changed = { ...verified, versionId: next.versionId };
    await stageModrinthPack(await row(server.id), changed, app.log, packActor);
    const staged = await row(server.id);
    expect(JSON.parse(staged.variables)).toMatchObject({
      JAVA_VERSION: '25',
      MODRINTH_VERSION: changed.versionId,
    });
    const corrected = await updateServer(
      staged,
      { variables: { JAVA_VERSION: '17' } },
      [],
      app.log,
    );
    expect(corrected.variables['JAVA_VERSION']).toBe('17');
  });

  it.each(['21', undefined])(
    'repairs Java %s on a legacy 26.1 pack without repinning',
    async (java) => {
      const { id } = await create();
      const variables = {
        TYPE: 'modrinth',
        EULA: 'true',
        VERSION: '26.1',
        MODRINTH_MODPACK: 'old-slug',
        MODRINTH_VERSION: 'legacy-pin',
        MODRINTH_LOADER: 'Fabric',
        JAVA_VERSION: java,
      };
      const legacy = await prisma.server.update({
        where: { id },
        data: { variables: JSON.stringify(variables) },
      });
      await expect(
        updateServer(
          legacy,
          { variables: { JAVA_VERSION: '25', MODRINTH_VERSION: next.versionId } },
          [],
          app.log,
        ),
      ).rejects.toMatchObject({ code: 'forbidden' });
      await updateServer(legacy, { variables: { JAVA_VERSION: '25' } }, [], app.log);
      expect(JSON.parse((await row(id)).variables)).toMatchObject({
        ...variables,
        TYPE: 'MODRINTH',
        MODRINTH_LOADER: 'fabric',
        JAVA_VERSION: '25',
      });
    },
  );

  it('uses the Java 25 image for Minecraft 26.1 packs and rejects an incompatible runtime edit', async () => {
    const modern = { ...pin, gameVersion: '26.1' };
    const created = await createServer(request, owner, app.log, modern);
    expect(created.variables['JAVA_VERSION']).toBe('25');
    const current = await row(created.id);
    await expect(
      updateServer(current, { variables: { JAVA_VERSION: '21' } }, [], app.log),
    ).rejects.toMatchObject({
      code: 'validation_failed',
      details: { 'variables.JAVA_VERSION': expect.any(Array) },
    });
    // A pre-existing pack may still be on the old default when the operator first pins it.
    const legacy = await prisma.server.update({
      where: { id: created.id },
      data: {
        variables: JSON.stringify({
          TYPE: 'MODRINTH',
          EULA: 'true',
          MODRINTH_MODPACK: pin.projectId,
          JAVA_VERSION: '21',
        }),
      },
    });
    await stageModrinthPack(legacy, modern, app.log, packActor);
    const driver = await driverFor();
    const recreate = vi.spyOn(driver, 'recreate');
    await lifecycle.startServer(created.id);
    expect(recreate.mock.lastCall?.[0].image).toMatch(/-java25$/);
  });

  it('blocks generic settings bypass in both directions and protects against stale writes', async () => {
    const created = await create();
    const server = await row(created.id);
    for (const variables of [
      { TYPE: 'PAPER' },
      { VERSION: 'LATEST' },
      { MODRINTH_MODPACK: 'Other123' },
      { MODRINTH_VERSION: '' },
      { MODRINTH_LOADER: 'quilt' },
    ]) {
      await expect(updateServer(server, { variables }, [], app.log)).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    const paper = await createServer(
      { ...request, variables: { TYPE: 'PAPER', EULA: 'true' } },
      owner,
      app.log,
    );
    const other = await row(paper.id);
    await expect(
      updateServer(other, { variables: created.variables }, [], app.log),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(stageModrinthPack(other, next, app.log, packActor)).rejects.toMatchObject({
      code: 'bad_request',
    });

    await stageModrinthPack(server, next, app.log, packActor);
    await expect(stageModrinthPack(server, pin, app.log, packActor)).rejects.toMatchObject({
      code: 'conflict',
    });
    const patch = { variables: { MOTD: 'Hello' } };
    await expect(updateServer(server, patch, [], app.log)).rejects.toMatchObject({
      code: 'conflict',
    });
    const fresh = await row(server.id);
    const updated = await updateServer(fresh, patch, [], app.log);
    expect(updated.variables).toMatchObject({
      MODRINTH_VERSION: next.versionId,
      MOTD: 'Hello',
      RCON_PASSWORD: '[redacted]',
    });
  });

  it('rejects busy, suspended and unexpectedly running servers and fails closed on inspection errors', async () => {
    const { id } = await create();
    const deferred = await row(id);
    const installing = lifecycle.installServer(id);
    await expect(stageModrinthPack(deferred, next, app.log, packActor)).rejects.toMatchObject({
      code: 'invalid_state',
      retryable: true,
    });
    await installing;
    const before = await row(id);
    const driver = await driverFor();
    driver.failNext('inspect', new PlatterError('node_unreachable', 'offline'));
    await expect(stageModrinthPack(before, next, app.log, packActor)).rejects.toMatchObject({
      code: 'node_unreachable',
    });
    await driver.start(id);
    await expect(stageModrinthPack(before, next, app.log, packActor)).rejects.toMatchObject({
      code: 'invalid_state',
    });
    await driver.kill(id);
    await prisma.server.update({ where: { id }, data: { suspended: true } });
    await expect(stageModrinthPack(before, next, app.log, packActor)).rejects.toMatchObject({
      code: 'invalid_state',
    });
    expect((await row(id)).variables).toBe(before.variables);
  });

  it('does not overwrite a settings edit that lands between inspecting the runtime and committing', async () => {
    const { id } = await create();
    const before = await row(id);
    const driver = await driverFor();
    const state = await driver.inspect(id);
    vi.spyOn(driver, 'inspect').mockImplementationOnce(async () => {
      // Simulate a writer outside the lifecycle lock. Local PATCH now
      // refuses a settings change while staging holds this lock.
      await prisma.server.update({
        where: { id },
        data: {
          variables: JSON.stringify({ ...JSON.parse(before.variables), MOTD: 'Concurrent edit' }),
        },
      });
      return state;
    });
    await expect(stageModrinthPack(before, next, app.log, packActor)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(JSON.parse((await row(id)).variables)).toMatchObject({
      MOTD: 'Concurrent edit',
      MODRINTH_VERSION: pin.versionId,
    });
  });

  it.each([true, false])(
    'skips a crash retry due during staging and cancels it only on success = %s',
    async (success) => {
      const { id } = await create();
      await lifecycle.startServer(id);
      const driver = await driverFor();
      // A silent exit, so the periodic supervisor is the sole source of the crash record.
      driver.crash(id, { message: 'Process exited' });
      const now = Date.now();
      await lifecycle.superviseOnce(now);
      expect(await statusOf(id)).toBe('crashed');
      const crashed = await row(id);
      // Pause staging inside the lifecycle lock until a due supervisor pass
      // finishes. Queueing a retry behind this lock would deadlock the test
      // and could boot a newly pinned release without an operator start.
      const inspect = driver.inspect.bind(driver);
      const start = vi.spyOn(driver, 'start');
      vi.spyOn(driver, 'inspect').mockImplementationOnce(async (serverId) => {
        await withTimeout(
          lifecycle.superviseOnce(now + 10_000),
          5000,
          'Retry queued behind staging',
        );
        return inspect(serverId);
      });
      if (success) {
        await stageModrinthPack(crashed, next, app.log, packActor);
      } else {
        driver.failNext('inspect');
        await expect(stageModrinthPack(crashed, next, app.log, packActor)).rejects.toMatchObject({
          code: 'driver_error',
        });
        expect((await row(id)).variables).toBe(crashed.variables);
      }
      expect(start).not.toHaveBeenCalled();
      await lifecycle.superviseOnce(now + 20_000);
      expect(start).toHaveBeenCalledTimes(success ? 0 : 1);
      expect((await driver.inspect(id)).running).toBe(!success);
      expect(await statusOf(id)).toBe(success ? 'crashed' : 'starting');
    },
  );
});

describe('boot signals', () => {
  it('holds a server at starting until the blueprint ready line appears', async () => {
    await seed({ blueprintKey: WATCHED.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    expect(await statusOf()).toBe('starting');

    const driver = await driverFor();
    driver.advance(5000);
    await waitForStatus('running');
  });

  it('retains the ordinary timeout fallback for other games', async () => {
    await seed({ blueprintKey: WATCHED.key });
    await lifecycle.installServer(SERVER_ID);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await lifecycle.startServer(SERVER_ID);
      vi.advanceTimersByTime(300_000);
      await lifecycle.withServerLock(SERVER_ID, async () => {});
      expect(await statusOf()).toBe('running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a late ready event from the previous run after a queued stop and start', async () => {
    await seed({ blueprintKey: WATCHED.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID);
    const stop = lifecycle.stopServer(SERVER_ID);
    const start = lifecycle.startServer(SERVER_ID);
    getLogHub(SERVER_ID).append({ stream: 'stdout', content: 'Done (1s)!' });
    await Promise.all([stop, start]);
    await lifecycle.withServerLock(SERVER_ID, async () => {});
    expect(await statusOf()).toBe('starting');
    (await driverFor()).advance(5000);
    await waitForStatus('running');
  });

  it('runs a single crash supervisor with a minimum interval and clears it on shutdown', async () => {
    await seed({ autoRestart: false });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID);
    const driver = await driverFor();
    driver.crash(SERVER_ID, { message: 'Stopped without logging' });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      lifecycle.startCrashSupervisor({ intervalMs: 1 });
      lifecycle.startCrashSupervisor({ intervalMs: 1 });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(999);
      expect(await statusOf()).toBe('running');
      vi.advanceTimersByTime(1);
      await waitForStatus('crashed');
      lifecycle.stopCrashSupervisor();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      lifecycle.stopCrashSupervisor();
      vi.useRealTimers();
    }
  });
});

describe('kill versus an operation already in flight', () => {
  it.each(['restartServer', 'reinstallServer'] as const)(
    'honours a kill while %s is checking whether the current game can be replaced',
    async (operation) => {
      const id = await seed({ autoStart: true });
      await lifecycle.installServer(id);
      const driver = await driverFor();
      const entered = new Deferred<void>();
      const release = new Deferred<void>();
      const rebuild = vi.spyOn(driver, 'recreate');
      vi.spyOn(driver, 'assertDataMount').mockImplementationOnce(async () => {
        entered.resolve(undefined);
        await release.promise;
      });

      const pending = lifecycle[operation](id);
      await entered.promise;
      await lifecycle.killServer(id);
      release.resolve(undefined);
      await pending;
      expect(await statusOf(id)).toBe('offline');
      expect(rebuild).not.toHaveBeenCalled();
      expect((await driver.inspect(id)).running).toBe(false);
    },
  );

  it('cancels queued starts through the interrupted tail and permits a fresh start', async () => {
    const id = await seed({ autoStart: true });
    await lifecycle.installServer(id);
    const driver = await driverFor();
    const start = vi.spyOn(driver, 'start');
    const gate = new Deferred<void>();
    const failed = lifecycle.withServerLock(id, async () => {
      await gate.promise;
      throw new Error('operation failed');
    });
    const stale = lifecycle.startServer(id);
    await lifecycle.killServer(id);
    const deliberate = lifecycle.startServer(id);
    gate.resolve(undefined);
    await expect(failed).rejects.toThrow('operation failed');
    await stale;
    await deliberate;
    expect(start).toHaveBeenCalledTimes(1);
    expect(await statusOf(id)).toBe('running');
  });

  it('does not let an interrupted restart bring the container back up', async () => {
    await seed({ blueprintKey: SLOW_STOP.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('running');

    // Not awaited: the restart is deliberately left sitting between its stop and its start,
    // which is the only moment the bug is reachable.
    const restarting = lifecycle.restartServer(SERVER_ID, OWNER_ID);
    await waitForStatus('restarting');

    await lifecycle.killServer(SERVER_ID, OWNER_ID);
    await restarting;

    // The most emphatic thing a user can press must not lose to the operation it is
    // documented to interrupt.
    expect(await statusOf()).toBe('offline');
    expect((await (await driverFor()).inspect(SERVER_ID)).running).toBe(false);
  });

  it('does not report a container as offline while it is still running', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);

    // The kill has to land *during* `driver.start`: the container does not exist yet when
    // the kill runs, so the kill has nothing to stop, and the start brings one up behind
    // it. `killServer` deliberately runs outside the lock, so nothing else notices.
    const driver = await driverFor();
    const realStart = driver.start.bind(driver);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gated = false;
    driver.start = async (id: string): Promise<void> => {
      if (!gated) {
        gated = true;
        await gate;
      }
      await realStart(id);
    };

    const starting = lifecycle.startServer(SERVER_ID, OWNER_ID);
    await waitForStatus('starting');
    await lifecycle.killServer(SERVER_ID, OWNER_ID);
    release?.();
    await starting;

    // The row and the runtime have to agree. An operator reading `offline` for a container
    // that is still serving players has no way to find out, and nothing corrects it: the
    // supervisor only inspects rows that claim to be live.
    expect(await statusOf()).toBe('offline');
    expect((await driverFor()).runningCount).toBe(0);
    expect((await (await driverFor()).inspect(SERVER_ID)).running).toBe(false);
  });

  it('leaves an ordinary restart alone', async () => {
    await seed({ blueprintKey: SLOW_STOP.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    await lifecycle.restartServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('running');
  });
});

describe('log-detected crashes', () => {
  it('drops a fatal signal queued by the previous container during a restart', async () => {
    await seed({ blueprintKey: CRASHY.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    const driver = await driverFor();
    const first = await driver.inspect(SERVER_ID);
    // Restart has the lock but is still reading the server row. The previous
    // run's subscription can still emit while the new container is pending.
    const restart = lifecycle.restartServer(SERVER_ID, OWNER_ID);
    getLogHub(SERVER_ID).append({ stream: 'stderr', content: 'FATAL from the old container' });
    await restart;
    await lifecycle.withServerLock(SERVER_ID, async () => {});
    const replacement = await driver.inspect(SERVER_ID);
    expect(replacement.id).not.toBe(first.id);
    expect(replacement.running).toBe(true);
    expect(await statusOf()).toBe('running');
  });

  it('marks a server crashed when the blueprint crash pattern appears', async () => {
    await seed({ blueprintKey: CRASHY.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('running');

    // A fatal line from a process that has not exited: `checkLiveness` only ever notices a
    // container that is already gone, so without a consumer for this signal the server sits
    // at `running` forever with nobody able to play on it.
    getLogHub(SERVER_ID).append({
      stream: 'stdout',
      content: '[main/FATAL]: Failed to load world',
    });

    await waitForStatus('crashed');
    expect((await (await driverFor()).inspect(SERVER_ID)).running).toBe(false);
  });

  it('ignores a crash pattern on a server that is already stopped', async () => {
    await seed({ blueprintKey: CRASHY.key });
    await lifecycle.installServer(SERVER_ID);
    expect(await statusOf()).toBe('offline');

    getLogHub(SERVER_ID).append({ stream: 'stdout', content: '[main/FATAL]: shutting down' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await statusOf()).toBe('offline');
  });

  it('keeps the log stream open past the ready line, with no console attached', async () => {
    await seed({ blueprintKey: WATCHED.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    (await driverFor()).advance(5000);
    await waitForStatus('running');

    // The boot watcher used to be the only subscriber and left at `ready`, which took the
    // driver stream down with it — so nothing was reading the log a crash pattern is in.
    expect(getLogHub(SERVER_ID).attached).toBe(true);

    await lifecycle.stopServer(SERVER_ID, OWNER_ID);
    expect(getLogHub(SERVER_ID).attached).toBe(false);
  });
});

describe('crash supervision', () => {
  beforeEach(async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
  });

  it('marks an unexpected exit as crashed and restarts it after a backoff', async () => {
    const driver = await driverFor();
    const now = Date.now();

    driver.crash(SERVER_ID, { exitCode: 1 });
    await lifecycle.superviseOnce(now);

    const crashed = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(crashed?.status).toBe('crashed');
    expect(crashed?.lastExitCode).toBe(1);
    expect(crashed?.lastCrashAt).not.toBeNull();

    // Too early: the backoff has not elapsed.
    await lifecycle.superviseOnce(now + 1000);
    expect(await statusOf()).toBe('crashed');

    await lifecycle.superviseOnce(now + 10_000);
    expect(await statusOf()).toBe('running');
  });

  it('leaves isolated exit 137 crashes on the ordinary policy without an OOM flag', async () => {
    const driver = await driverFor();
    let now = Date.now();
    for (let run = 0; run < 3; run += 1) {
      driver.crash(SERVER_ID, { exitCode: 137 });
      await lifecycle.superviseOnce(now);
      await lifecycle.superviseOnce(now + 30_000);
      expect(await statusOf()).toBe('running');
      now += 90_000;
      await lifecycle.superviseOnce(now);
    }
    expect(
      getLogHub(SERVER_ID)
        .backlog()
        .some((line) => line.content.includes('out of memory')),
    ).toBe(false);
  });

  it('counts one OOM when the same exit must be inspected after a failed status write', async () => {
    const driver = await driverFor();
    const now = Date.now();
    driver.crash(SERVER_ID, { oom: true, exitCode: 137 });
    const update = vi
      .spyOn(prisma.server, 'updateMany')
      .mockRejectedValueOnce(new Error('status write interrupted'))
      .mockRejectedValueOnce(new Error('status write interrupted'));
    try {
      await lifecycle.superviseOnce(now);
      await lifecycle.superviseOnce(now + 1000);
    } finally {
      update.mockRestore();
    }
    await lifecycle.superviseOnce(now + 2000);
    expect(await statusOf()).toBe('crashed');
    await lifecycle.superviseOnce(now + 7000);
    expect(await statusOf()).toBe('running');
  });

  it('forgives prior OOM kills after a stable run and resets the delay', async () => {
    const driver = await driverFor();
    const now = Date.now();
    for (const offset of [0, 80_000]) {
      driver.crash(SERVER_ID, { oom: true, exitCode: 137 });
      await lifecycle.superviseOnce(now + offset);
      await lifecycle.superviseOnce(now + offset + 10_000);
      expect(await statusOf()).toBe('running');
    }
    await lifecycle.superviseOnce(now + 100_000);
    await lifecycle.superviseOnce(now + 280_000);
    driver.crash(SERVER_ID, { oom: true, exitCode: 137 });
    await lifecycle.superviseOnce(now + 290_000);
    await lifecycle.superviseOnce(now + 295_000);
    expect(await statusOf()).toBe('running');
  });

  it('stops retrying after three crashes inside a minute', async () => {
    const driver = await driverFor();
    let now = Date.now();

    for (let crash = 1; crash <= 3; crash += 1) {
      driver.crash(SERVER_ID, { exitCode: 1 });
      await lifecycle.superviseOnce(now);
      expect(await statusOf()).toBe('crashed');
      if (crash < 3) {
        now += 10_000;
        await lifecycle.superviseOnce(now);
        expect(await statusOf()).toBe('running');
        now += 1000;
      }
    }

    // The cutoff has latched: no later tick brings it back, however long we wait.
    await lifecycle.superviseOnce(now + 60_000);
    await lifecycle.superviseOnce(now + 600_000);
    expect(await statusOf()).toBe('crashed');
    expect((await driverFor()).runningCount).toBe(0);
  });

  it('never restarts a server the operator stopped', async () => {
    await lifecycle.stopServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('offline');

    await lifecycle.superviseOnce(Date.now());
    await lifecycle.superviseOnce(Date.now() + 60_000);
    expect(await statusOf()).toBe('offline');
    expect((await driverFor()).runningCount).toBe(0);
  });

  it('treats an exit during a stop as the stop finishing, not a crash', async () => {
    // What a process killed mid-stop leaves behind.
    const driver = await driverFor();
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'stopping' } });
    driver.crash(SERVER_ID, { exitCode: 137 });

    await lifecycle.superviseOnce(Date.now());

    const row = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(row?.status).toBe('offline');
    expect(row?.lastCrashAt).toBeNull();
  });

  it('does not call a stop that completed mid-pass a crash', async () => {
    // Two servers, so the pass has somewhere to be while the stop lands. The rows the pass
    // works from were read before it started; the second one still says `running` long
    // after the operator's stop finished, and deciding "crash or expected exit" from that
    // snapshot turned a deliberate shutdown into a crash — with an automatic restart of a
    // server somebody had just turned off.
    const other = await seed({ id: 'srv_other', hostPort: 25001 });
    await lifecycle.installServer(other);
    await lifecycle.startServer(other, OWNER_ID);

    const driver = await driverFor();
    const realInspect = driver.inspect.bind(driver);
    let stopped = false;
    driver.inspect = async (id: string) => {
      if (!stopped) {
        stopped = true;
        await lifecycle.stopServer(other, OWNER_ID);
      }
      return realInspect(id);
    };

    driver.crash(SERVER_ID, { exitCode: 1 });
    await lifecycle.superviseOnce(Date.now());
    driver.inspect = realInspect;

    const row = await prisma.server.findUnique({ where: { id: other } });
    expect(row?.status).toBe('offline');
    expect(row?.lastCrashAt).toBeNull();

    // And the next pass leaves it alone rather than starting it back up.
    await lifecycle.superviseOnce(Date.now() + 60_000);
    expect(await statusOf(other)).toBe('offline');
  });

  it('leaves a crashed server alone when autoRestart is off', async () => {
    await prisma.server.update({ where: { id: SERVER_ID }, data: { autoRestart: false } });
    const driver = await driverFor();
    const now = Date.now();

    driver.crash(SERVER_ID, { exitCode: 1 });
    await lifecycle.superviseOnce(now);
    await lifecycle.superviseOnce(now + 600_000);

    expect(await statusOf()).toBe('crashed');
  });
});

describe('reconcile', () => {
  it('leaves other running games without a new background log stream', async () => {
    await seed({ blueprintKey: CRASHY.key });
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID);
    lifecycle.resetLifecycleState();
    resetLogHubs();
    await lifecycle.reconcile();
    expect(await statusOf()).toBe('running');
    expect(getLogHub(SERVER_ID).attached).toBe(false);
  });

  it('keeps a failed first installation retryable across a panel restart', async () => {
    await seed();
    (await driverFor()).failNext('pullImage');
    await expect(lifecycle.installServer(SERVER_ID)).rejects.toMatchObject({
      code: 'driver_error',
    });
    expect(await statusOf()).toBe('install_failed');
    await lifecycle.reconcile();
    expect(await statusOf()).toBe('install_failed');
    await lifecycle.startServer(SERVER_ID, OWNER_ID);
    expect(await statusOf()).toBe('running');
  });

  it('corrects a stored status that the runtime disagrees with', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    // The container died while Platter was not running.
    const driver = await driverFor();
    driver.crash(SERVER_ID, { exitCode: 1 });

    const result = await lifecycle.reconcile();
    expect(result.checked).toBe(1);
    expect(result.corrected).toBe(1);
    expect(await statusOf()).toBe('crashed');
  });

  it('brings back a server that was running and has autoStart on', async () => {
    await seed({ autoStart: true });
    // autoStart also means "come up as soon as the install finishes".
    await lifecycle.installServer(SERVER_ID);
    expect(await statusOf()).toBe('running');

    // A clean exit while we were down: nothing crashed, but it was meant to be up.
    const driver = await driverFor();
    await driver.stop(SERVER_ID, { signal: 'SIGTERM', timeoutSeconds: 30 });

    const result = await lifecycle.reconcile();
    expect(result.started).toBe(1);
    expect(await statusOf()).toBe('running');
  });

  it('flags a managed container with no server record instead of destroying it', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);

    const driver = await driverFor();
    await driver.create({
      serverId: 'srv_ghost',
      name: 'ghost',
      image: 'example/test:1',
      command: null,
      env: {},
      dataHostPath: path.join(dataDir, 'servers', 'srv_ghost'),
      dataPath: '/data',
      ports: [],
      limits: { memoryMb: 512, swapMb: 0, cpuCores: 0, ioWeight: 500, pidsLimit: 512 },
      labels: { 'platter.managed': 'true' },
      interactive: true,
    });

    const result = await lifecycle.reconcile();
    expect(result.orphans).toEqual([
      { nodeId: NODE_ID, serverId: 'srv_ghost', containerId: expect.any(String) },
    ]);
    // Flagged, not removed.
    expect((await driver.inspect('srv_ghost')).exists).toBe(true);
  });

  it('leaves a suspended server stored status alone', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    const driver = await driverFor();
    await driver.remove(SERVER_ID);
    await prisma.server.update({ where: { id: SERVER_ID }, data: { suspended: true } });

    const result = await lifecycle.reconcile();
    expect(result.corrected).toBe(0);
    // The stored status is the state it returns to when the suspension is lifted.
    expect(await statusOf()).toBe('running');
    expect((await prisma.server.findUnique({ where: { id: SERVER_ID } }))?.containerId).toBeNull();
  });

  it('leaves an unreachable node alone rather than guessing', async () => {
    await seed({ status: 'running' });
    const driver = await driverFor();
    driver.setReachable(false);

    const result = await lifecycle.reconcile();
    expect(result.unreachableNodes).toEqual([NODE_ID]);
    expect(await statusOf()).toBe('running');
  });
});

describe('deleteServer', () => {
  it('leaves a shadowed server available for recovery before claiming deletion', async () => {
    const id = await seed({ autoStart: true });
    await lifecycle.installServer(id);
    const driver = await driverFor();
    const check = vi
      .fn()
      .mockRejectedValue(new PlatterError('invalid_state', 'Recover this world.'));
    Object.assign(driver, { assertReplaceable: check });
    const remove = vi.spyOn(driver, 'remove');
    await expect(lifecycle.deleteServer(id)).rejects.toThrow('Recover this world');
    expect(check).toHaveBeenCalledWith(id);
    expect(remove).not.toHaveBeenCalled();
    expect(await statusOf(id)).toBe('running');
    expect(await prisma.allocation.count({ where: { serverId: id } })).toBe(1);
    await lifecycle.stopServer(id);
    expect(await statusOf(id)).toBe('offline');
  });

  it('retains the row, archives and ports on failure, then retries without the container or data root', async () => {
    const id = await seed({ id: 'srv_retry' });
    await lifecycle.installServer(id);
    const driver = await driverFor();
    const game = lifecycle.serverDataDir(id);
    const archives = path.join(dataDir, 'backups', id);
    const neighbor = path.join(dataDir, 'unrelated');
    await mkdir(neighbor, { recursive: true });
    await writeFile(path.join(neighbor, 'keep'), 'unchanged');
    await mkdir(path.dirname(archives), { recursive: true });
    await symlink(neighbor, archives);
    await prisma.backup.create({
      data: { id: 'bak_retry', name: 'Keep', serverId: id, status: 'completed' },
    });
    await expect(lifecycle.deleteServer(id)).rejects.toMatchObject({ code: 'conflict' });
    expect((await driver.inspect(id)).exists).toBe(false);
    expect((await prisma.server.findUniqueOrThrow({ where: { id } })).status).toBe('deleting');
    expect(await prisma.backup.count({ where: { serverId: id } })).toBe(1);
    expect(await prisma.allocation.count({ where: { serverId: id } })).toBe(1);
    expect((await stat(game)).isDirectory()).toBe(true);
    expect(await readFile(path.join(neighbor, 'keep'), 'utf8')).toBe('unchanged');
    await rm(archives);
    // A previous attempt may have finished the data tree before encountering an I/O error.
    await rm(game, { recursive: true });
    await mkdir(archives);
    await writeFile(path.join(archives, 'bak_retry.tar.gz'), 'archive');
    await lifecycle.deleteServer(id);
    expect(await prisma.server.findUnique({ where: { id } })).toBeNull();
    expect(await prisma.allocation.count({ where: { serverId: id } })).toBe(0);
    expect(await prisma.backup.count({ where: { serverId: id } })).toBe(0);
    await expect(stat(archives)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['pending', 'running', 'restoring'])(
    'does not remove a server while a backup is %s',
    async (status) => {
      const id = await seed({ status: 'offline' });
      await prisma.backup.create({ data: { id: 'bak_busy', name: 'Busy', serverId: id, status } });
      await expect(lifecycle.deleteServer(id)).rejects.toMatchObject({ code: 'invalid_state' });
      expect((await prisma.server.findUniqueOrThrow({ where: { id } })).status).toBe('offline');
      expect(await prisma.backup.count({ where: { serverId: id } })).toBe(1);
    },
  );

  it('excludes active file edits before touching the driver and through teardown', async () => {
    const { withDataEdit } = await import('../../lib/restore-guard.js');
    const id = await seed({ status: 'offline' });
    const driver = await driverFor();
    const remove = vi.spyOn(driver, 'remove');
    await withDataEdit(id, async () => {
      await expect(lifecycle.deleteServer(id)).rejects.toMatchObject({
        code: 'invalid_state',
        retryable: true,
      });
    });
    expect(remove).not.toHaveBeenCalled();
    expect((await prisma.server.findUniqueOrThrow({ where: { id } })).status).toBe('offline');
    remove.mockImplementationOnce(async () => {
      await expect(withDataEdit(id, async () => undefined)).rejects.toMatchObject({
        code: 'invalid_state',
      });
    });
    await lifecycle.deleteServer(id);
    expect(remove).toHaveBeenCalledTimes(1);
    remove.mockRestore();
  });

  it('removes the container, the data and the row, and frees the ports', async () => {
    await seed();
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID, OWNER_ID);

    const driver = await driverFor();
    await lifecycle.deleteServer(SERVER_ID, OWNER_ID);

    expect(await prisma.server.findUnique({ where: { id: SERVER_ID } })).toBeNull();
    expect((await driver.inspect(SERVER_ID)).exists).toBe(false);

    const allocation = await prisma.allocation.findUnique({ where: { id: `alc_${SERVER_ID}` } });
    expect(allocation?.serverId).toBeNull();
    expect(allocation?.portName).toBeNull();

    await expect(stat(path.join(dataDir, 'servers', SERVER_ID))).rejects.toThrow();
  });
});

describe('setStatus', () => {
  it('is the single writer, and tells everyone watching', async () => {
    await seed();
    const seen: string[] = [];
    const hub = getLogHub(SERVER_ID);
    const unsubscribe = hub.subscribe((event) => {
      if (event.type === 'status') seen.push(event.status);
    });

    try {
      await lifecycle.setStatus(SERVER_ID, 'installing', { message: 'Installing…' });
      await lifecycle.setStatus(SERVER_ID, 'crashed', { exitCode: 9 });
    } finally {
      unsubscribe();
    }

    expect(seen).toEqual(['installing', 'crashed']);
    const row = await prisma.server.findUnique({ where: { id: SERVER_ID } });
    expect(row?.status).toBe('crashed');
    expect(row?.lastExitCode).toBe(9);
    expect(hub.backlog().some((line) => line.content === 'Installing…')).toBe(true);
  });
});

describe('survival game launchers', () => {
  const app = Fastify({ logger: false });
  it('preserves a disabled Valheim update schedule through create, edit and relaunch', async () => {
    const created = await createServer(
      createServerRequestSchema.parse({
        name: 'Valheim',
        blueprintKey: 'valheim',
        variables: { SERVER_PASS: 'fixture', UPDATE_CRON: '', RESTART_CRON: '0 5 * * Sun' },
        autoStart: false,
        startOnCreate: false,
      }),
      { id: OWNER_ID, role: 'owner' },
      app.log,
    );
    expect(created.variables).toMatchObject({ UPDATE_CRON: '', RESTART_CRON: '0 5 * * Sun' });
    const where = { id: created.id };
    const first = await prisma.server.findUniqueOrThrow({ where });
    await expect(
      updateServer(first, { variables: { UPDATE_CRON: '0 0 * * 7' } }, [], app.log),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    const updated = await updateServer(first, { variables: { RESTART_CRON: '' } }, [], app.log);
    const disabled = { UPDATE_CRON: '', RESTART_CRON: '' };
    expect(updated.variables).toMatchObject(disabled);
    const latest = await prisma.server.findUniqueOrThrow({ where });
    expect(JSON.parse(latest.variables)).toMatchObject(disabled);
    const driver = await driverFor();
    const recreate = vi.spyOn(driver, 'recreate');
    await lifecycle.installServer(created.id);
    await lifecycle.startServer(created.id);
    expect(recreate.mock.calls.length).toBeGreaterThan(0);
    for (const [spec] of recreate.mock.calls) expect(spec.env).toMatchObject(disabled);
    await lifecycle.stopServer(created.id);
  });

  it.each([
    ['valheim', 'Game server connected', 'SIGTERM', 120],
    ['rust', 'Server startup complete', 'SIGTERM', 180],
    ['dont-starve-together', 'Telling Client our new session identifier', 'SIGINT', 720],
  ] as const)(
    'keeps %s stopping until the wrapper exits',
    async (blueprintKey, ready, signal, timeoutSeconds) => {
      await seed({ blueprintKey, autoStart: true });
      const rust = blueprintKey === 'rust';
      if (rust)
        await prisma.server.update({
          where: { id: SERVER_ID },
          data: { variables: JSON.stringify({ RUST_RCON_WEB: 'false' }) },
        });
      const driver = await driverFor();
      const hub = getLogHub(SERVER_ID);
      const notices = vi.spyOn(hub, 'system');
      const write = vi.spyOn(driver, 'writeStdin');
      await lifecycle.installServer(SERVER_ID);
      hub.append({ stream: 'stdout', content: ready });
      await waitForStatus('running');
      expect(notices.mock.calls.some(([line]) => line.includes('Confirm a recent save'))).toBe(
        rust,
      );
      const started = new Deferred<void>();
      const release = new Deferred<void>();
      const stop = driver.stop.bind(driver);
      const stopping = vi.spyOn(driver, 'stop').mockImplementationOnce(async (id, opts) => {
        started.resolve(undefined);
        await release.promise;
        return stop(id, opts);
      });
      const pending = lifecycle.stopServer(SERVER_ID);
      await started.promise;
      try {
        expect(stopping).toHaveBeenCalledExactlyOnceWith(SERVER_ID, { signal, timeoutSeconds });
        expect(await statusOf()).toBe('stopping');
        expect(write).not.toHaveBeenCalled();
      } finally {
        release.resolve(undefined);
        await pending;
      }
      expect(await statusOf()).toBe('offline');
    },
  );
});

describe('Bedrock access settings', () => {
  const app = Fastify({ logger: false });
  it('rejects an access conflict on creation without creating a server or accepting the EULA', async () => {
    const input = createServerRequestSchema.parse({
      name: 'Bedrock',
      blueprintKey: 'minecraft-bedrock',
      startOnCreate: false,
      autoStart: false,
      variables: { EULA: 'false', ALLOW_LIST_USERS: 'Rose', ALLOW_LIST: 'false' },
    });
    await expect(
      createServer(input, { id: OWNER_ID, role: 'owner' }, app.log),
    ).rejects.toMatchObject({
      code: 'validation_failed',
      details: { 'variables.ALLOW_LIST_USERS': [expect.stringContaining('clear Allowed players')] },
    });
    expect(await prisma.server.count()).toBe(0);
  });
  it('keeps legacy restrictions until explicitly edited and never rewrites native access files', async () => {
    await seed({ blueprintKey: 'minecraft-bedrock', status: 'offline' });
    const where = { id: SERVER_ID };
    const root = lifecycle.serverDataDir(SERVER_ID);
    await mkdir(root, { recursive: true });
    const files = ['permissions.json', 'allowlist.json', 'worlds-note.txt'];
    for (const name of files) await writeFile(path.join(root, name), 'existing data');
    const legacy = {
      EULA: 'false',
      ALLOW_LIST: 'false',
      ALLOW_LIST_USERS: 'Rose, Harper',
      OPS: 'Operator One',
    };
    const before = await prisma.server.update({
      where,
      data: { variables: JSON.stringify(legacy) },
    });
    const edit = (server: typeof before, variables: Record<string, string>) =>
      updateServer(server, { variables }, ['server.update'], app.log);
    const renamed = await edit(before, { SERVER_NAME: 'New name' });
    expect(renamed.variables).toMatchObject(legacy);
    const current = await prisma.server.findUniqueOrThrow({ where });
    await expect(edit(current, { ALLOW_LIST_USERS: 'Harper' })).rejects.toMatchObject({
      code: 'validation_failed',
    });
    expect((await prisma.server.findUniqueOrThrow({ where })).variables).toBe(current.variables);
    const managed = await edit(current, { ALLOW_LIST: 'true' });
    expect(managed.variables).toMatchObject({
      ALLOW_LIST_USERS: 'Rose,Harper',
      ALLOW_LIST: 'true',
    });
    const enabled = await prisma.server.findUniqueOrThrow({ where });
    await expect(edit(enabled, { ALLOW_LIST: 'false' })).rejects.toMatchObject({
      code: 'validation_failed',
    });
    const cleared = await edit(enabled, { ALLOW_LIST: 'false', ALLOW_LIST_USERS: '', OPS: '' });
    expect(cleared.variables).not.toHaveProperty('OPS');
    expect(cleared.variables).not.toHaveProperty('ALLOW_LIST_USERS');
    for (const name of files)
      expect(await readFile(path.join(root, name), 'utf8')).toBe('existing data');
  });
});
