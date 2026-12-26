import { createHash } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { isMockDriver, MockDriver } from '../../orchestration/mock.js';
import { measureDiskUsage, invalidateDiskUsage } from '../../lib/storage.js';
import { withDataEdit } from '../../lib/restore-guard.js';
import { createPackActor } from '../../test/pack-actor.js';
import { testPaths } from '../../test/setup.js';
import { PlatterError, blueprintSchema, type Blueprint } from '@platter/shared';
import type * as Blueprints from '../blueprints.js';

// Real SQLite, native storage workers and game files. The simulator keeps Docker isolated.
const dataDir = path.join(testPaths.workdir, 'data');

const catalogue = vi.hoisted(() => new Map<string, unknown>());

vi.mock('../blueprints.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Blueprints>();
  return {
    ...actual,
    getBlueprint: (key: string): unknown => catalogue.get(key) ?? actual.getBlueprint(key),
  };
});

const { prisma } = await import('../../db.js');
const { getDriver, resetDrivers } = await import('../../orchestration/registry.js');
const { getLogHub, resetLogHubs } = await import('../../orchestration/log-buffer.js');
const { serverBackupDir, serverDataDir } = await import('../../lib/paths.js');
const storage = await import('../../lib/storage.js');
const backups = await import('../backups.js');
const lifecycle = await import('../lifecycle.js');

const NODE_ID = 'nod_test';
const OWNER_ID = 'usr_test';
const SERVER_ID = 'srv_test';

const BLUEPRINT: Blueprint = blueprintSchema.parse({
  key: 'test-game',
  name: 'Test Game',
  game: 'Test',
  image: 'example/test:1',
  icon: { monogram: 'TG', hue: 200 },
  minMemoryMb: 512,
  recommendedMemoryMb: 1024,
  minDiskMb: 512,
  ports: [{ name: 'game', label: 'Game', containerPort: 25565, protocol: 'tcp', primary: true }],
  variables: [],
  files: [],
  stop: { strategy: 'signal', signal: 'SIGTERM', timeoutSeconds: 5 },
});
catalogue.set(BLUEPRINT.key, BLUEPRINT);

async function seedServer(status = 'offline'): Promise<string> {
  await prisma.node.upsert({
    where: { id: NODE_ID },
    update: {},
    create: {
      id: NODE_ID,
      name: 'test',
      driver: 'mock',
      endpoint: 'mock://local',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25999,
      memoryTotalMb: 65_536,
      diskTotalMb: 1_048_576,
      cpuCores: 8,
    },
  });
  await prisma.user.upsert({
    where: { id: OWNER_ID },
    update: {},
    create: {
      id: OWNER_ID,
      email: 'owner@example.test',
      username: 'owner',
      displayName: 'Owner',
      passwordHash: 'x',
      role: 'owner',
      avatarColor: '#000000',
    },
  });
  await prisma.server.create({
    data: {
      id: SERVER_ID,
      name: 'Test Server',
      blueprintKey: BLUEPRINT.key,
      nodeId: NODE_ID,
      ownerId: OWNER_ID,
      status,
      memoryMb: 1024,
      diskMb: 2048,
      cpuCores: 0,
      variables: '{}',
      autoStart: false,
      autoRestart: false,
      installedAt: new Date(),
    },
  });
  await prisma.allocation.create({
    data: {
      id: `alc_${SERVER_ID}`,
      nodeId: NODE_ID,
      hostIp: '0.0.0.0',
      hostPort: 25000,
      protocol: 'tcp',
      serverId: SERVER_ID,
      portName: 'game',
      primary: true,
    },
  });

  const dir = serverDataDir(SERVER_ID);
  await mkdir(path.join(dir, 'world'), { recursive: true });
  await writeFile(path.join(dir, 'world', 'level.dat'), 'a world');
  await writeFile(path.join(dir, 'server.log'), 'a log');
  return SERVER_ID;
}

/** Polls until the row leaves `pending`/`running`; the archive is built off-request. */
async function settle(backupId: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await prisma.backup.findUnique({ where: { id: backupId } });
    if (row && row.status !== 'pending' && row.status !== 'running') return row.status;
    if (Date.now() > deadline) throw new Error(`backup ${backupId} never settled`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(async () => {
  invalidateDiskUsage(serverDataDir(SERVER_ID));
  resetDrivers();
  resetLogHubs();
});

afterEach(async () => {
  for (const table of ['backup', 'allocation', 'server', 'user', 'node'] as const) {
    await (prisma[table] as { deleteMany: () => Promise<unknown> }).deleteMany();
  }
  // Every test reuses `SERVER_ID`, so the directories have to go too or one test's archives
  // are counted by the next one's assertions.
  await rm(dataDir, { recursive: true, force: true });
});

/** A promise the test resolves by hand, for holding a lock open at a chosen moment. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  return { promise, open };
}

const tick = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// =======================================================================================

describe('read-only backup inventory', () => {
  const directory = serverBackupDir(SERVER_ID);
  const inspect = backups.checkBackupStorage;
  afterEach(async () => {
    vi.restoreAllMocks();
    await backups.drainBackupJobs();
    await backups.recoverInterruptedBackups({ warn: vi.fn() });
  });

  it('keeps a failed publication visible after metadata rotation and never authorizes cleanup', async () => {
    await seedServer();
    await mkdir(directory, { recursive: true });
    const bytes = 'publication contents';
    const id = 'bak_leftover';
    const file = path.join(directory, id + '.tar.gz');
    await writeFile(file, bytes);
    await writeFile(file + '.part', 'staging');
    await prisma.backup.createMany({
      data: Array.from({ length: 11 }, (_, i) => ({
        id: i === 0 ? id : 'bak_new' + i,
        name: 'failed',
        serverId: SERVER_ID,
        status: 'failed',
        automatic: true,
        createdAt: new Date(1_700_000_000_000 + i),
      })),
    });
    const before = await inspect(SERVER_ID);
    expect(before).toMatchObject({ complete: true, recognizedFiles: 2, checkedBackups: 0 });
    expect(before.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          backupId: id,
          file: 'archive',
          reason: 'unconfirmed',
          sizeBytes: bytes.length,
        }),
        expect.objectContaining({ backupId: id, file: 'partial', reason: 'partial', sizeBytes: 7 }),
      ]),
    );
    const result = await backups.createScheduledBackup(SERVER_ID, null, false);
    expect(result.error).toBeNull();
    expect(await prisma.backup.findUnique({ where: { id } })).toBeNull();
    const after = await inspect(SERVER_ID);
    expect(after).toMatchObject({ complete: true, recognizedFiles: 3, checkedBackups: 1 });
    expect(after.issues).toContainEqual(
      expect.objectContaining({ backupId: id, reason: 'untracked' }),
    );
    expect(await readFile(file, 'utf8')).toBe(bytes);
    expect(await readFile(file + '.part', 'utf8')).toBe('staging');
  });

  it.each(['backup', 'restore', 'delete'])(
    'gives a %s priority even if it finishes during the check',
    async (action) => {
      await seedServer();
      const { backupId: id } = await backups.createScheduledBackup(SERVER_ID, null, false);
      const entered = gate(),
        wait = gate();
      const real = storage.inspectBackupStorage;
      vi.spyOn(storage, 'inspectBackupStorage').mockImplementationOnce(async (...args) => {
        // Hold a complete worker result through the entire mutation. A
        // completed restore in particular does not change any checked fields.
        const before = await real(...args);
        entered.open();
        await wait.promise;
        return before;
      });
      const scan = inspect(SERVER_ID);
      try {
        await Promise.race([entered.promise, scan]);
        await expect(inspect(SERVER_ID)).rejects.toMatchObject({ code: 'conflict' });
        expect(backups.backupInProgress(SERVER_ID)).toBe(false);
        if (action === 'backup')
          expect((await backups.createScheduledBackup(SERVER_ID, null, false)).error).toBeNull();
        if (action === 'restore') await backups.restoreBackup(id);
        if (action === 'delete') await backups.deleteBackup(id);
      } finally {
        wait.open();
      }
      await expect(scan).rejects.toMatchObject({ code: 'conflict' });
      expect((await inspect(SERVER_ID)).complete).toBe(true);
    },
  );

  it('does not lock game files, verification or power during a storage check', async () => {
    await seedServer();
    const { backupId: id } = await backups.createScheduledBackup(SERVER_ID, null, false);
    const entered = gate(),
      wait = gate();
    const real = storage.inspectBackupStorage;
    vi.spyOn(storage, 'inspectBackupStorage').mockImplementationOnce(async (...args) => {
      entered.open();
      await wait.promise;
      return real(...args);
    });
    const scan = inspect(SERVER_ID);
    try {
      await Promise.race([entered.promise, scan]);
      await withDataEdit(SERVER_ID, async () => undefined);
      await lifecycle.withIdleServerLock(SERVER_ID, async () => undefined);
      await backups.verifyBackup(SERVER_ID, id);
    } finally {
      wait.open();
    }
    expect((await scan).issues).toEqual([]);
  });

  it('drops a completed worker response if server deletion began while it was reading', async () => {
    await seedServer();
    const real = storage.inspectBackupStorage;
    vi.spyOn(storage, 'inspectBackupStorage').mockImplementationOnce(async (...args) => {
      const before = await real(...args);
      await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'deleting' } });
      return before;
    });
    await expect(inspect(SERVER_ID)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('refuses scans during backup preflight, file deletion and restore claims', async () => {
    await seedServer();
    const creating = backups.createScheduledBackup(SERVER_ID, null, false);
    await expect(inspect(SERVER_ID)).rejects.toMatchObject({ code: 'conflict' });
    const { backupId: id } = await creating;
    await prisma.backup.update({ where: { id }, data: { status: 'restoring' } });
    await expect(inspect(SERVER_ID)).rejects.toMatchObject({ code: 'conflict' });
    await prisma.backup.update({ where: { id }, data: { status: 'completed' } });
    const entered = gate(),
      wait = gate();
    const remove = storage.removeBackupArchive;
    vi.spyOn(storage, 'removeBackupArchive').mockImplementationOnce(async (...args) => {
      entered.open();
      await wait.promise;
      return remove(...args);
    });
    const deleting = backups.deleteBackup(id);
    try {
      await Promise.race([entered.promise, deleting]);
      await expect(inspect(SERVER_ID)).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      wait.open();
      await deleting;
    }
    expect((await inspect(SERVER_ID)).recognizedFiles).toBe(0);
  });

  it('discards a result if the recorded size changed during inspection', async () => {
    await seedServer();
    const { backupId: id } = await backups.createScheduledBackup(SERVER_ID, null, false);
    const real = storage.inspectBackupStorage;
    vi.spyOn(storage, 'inspectBackupStorage').mockImplementationOnce(async (...args) => {
      const report = await real(...args);
      await prisma.backup.update({ where: { id }, data: { sizeBytes: 3n } });
      return report;
    });
    await expect(inspect(SERVER_ID)).rejects.toMatchObject({ code: 'conflict' });
    expect((await inspect(SERVER_ID)).issues).toContainEqual(
      expect.objectContaining({ backupId: id, reason: 'size_mismatch', expectedSizeBytes: 3 }),
    );
  });

  it('cannot label archives untracked from an incomplete database listing', async () => {
    await seedServer();
    await prisma.backup.createMany({
      data: Array.from({ length: 257 }, (_, i) => ({
        id: 'bak_old' + i,
        name: 'old',
        serverId: SERVER_ID,
        status: 'completed',
      })),
    });
    const worker = vi.spyOn(storage, 'inspectBackupStorage');
    expect(await inspect(SERVER_ID)).toMatchObject({
      complete: false,
      checkedBackups: 0,
      recognizedFiles: 0,
      issues: [],
    });
    expect(worker).not.toHaveBeenCalled();
  });

  it.each(['client', 'shutdown'])('cancels the worker on %s and releases storage', async (kind) => {
    await seedServer();
    const client = new AbortController();
    const entered = gate();
    vi.spyOn(storage, 'inspectBackupStorage').mockImplementationOnce(
      (_root, _id, _rows, signal) =>
        new Promise((_resolve, reject) => {
          entered.open();
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        }),
    );
    const scan = inspect(SERVER_ID, client.signal);
    await Promise.race([entered.promise, scan]);
    if (kind === 'client') {
      client.abort();
      await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
    } else {
      const drain = backups.drainBackupJobs();
      await expect(scan).rejects.toMatchObject({ code: 'invalid_state' });
      await drain;
      await backups.recoverInterruptedBackups({ warn: vi.fn() });
    }
    expect((await inspect(SERVER_ID)).complete).toBe(true);
  });
});

describe('read-only backup checks', () => {
  async function archived() {
    await seedServer();
    const { id } = await backups.createBackup(SERVER_ID, { ignore: ['*.log'], locked: true });
    expect(await settle(id)).toBe('completed');
    return { id, file: path.join(serverBackupDir(SERVER_ID), id + '.tar.gz') };
  }

  it('checks a locked archive on a running server without changing live files or restore history', async () => {
    const { id } = await archived();
    const live = path.join(serverDataDir(SERVER_ID), 'world', 'level.dat');
    await writeFile(live, 'newer');
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'running' } });
    const stop = vi.spyOn(lifecycle, 'stopServerHeldLock');
    const before = await backups.getBackup(id);
    const result = await backups.verifyBackup(SERVER_ID, id);
    expect(result).toMatchObject({ bytes: 7, entries: 2 });
    expect(new Date(result.verifiedAt).toISOString()).toBe(result.verifiedAt);
    expect(stop).not.toHaveBeenCalled();
    expect(await backups.getBackup(id)).toEqual(before);
    expect(await readFile(live, 'utf8')).toBe('newer');
    await expect(backups.verifyBackup('srv_other', id)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(backups.getBackupDownload('srv_other', id)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('prevents downtime if a valid older backup no longer fits the allocation', async () => {
    await seedServer();
    await writeFile(path.join(serverDataDir(SERVER_ID), 'large.bin'), Buffer.alloc(1024 * 1024));
    const { id } = await backups.createBackup(SERVER_ID);
    expect(await settle(id)).toBe('completed');
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { status: 'running', diskMb: 1 },
    });
    const stop = vi.spyOn(lifecycle, 'stopServerHeldLock');
    await expect(backups.verifyBackup(SERVER_ID, id)).rejects.toMatchObject({
      code: 'insufficient_resources',
    });
    await expect(backups.restoreBackup(id, { truncate: true })).rejects.toMatchObject({
      code: 'insufficient_resources',
    });
    expect(stop).not.toHaveBeenCalled();
    expect((await backups.getBackup(id)).status).toBe('completed');
  });

  it('refuses a checksum-valid damaged gzip before stopping a game', async () => {
    const { id, file } = await archived();
    const broken = (await readFile(file)).subarray(0, -6);
    await writeFile(file, broken);
    await prisma.backup.update({
      where: { id },
      data: {
        sizeBytes: BigInt(broken.length),
        checksum: createHash('sha256').update(broken).digest('hex'),
      },
    });
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'running' } });
    const stop = vi.spyOn(lifecycle, 'stopServerHeldLock');
    await expect(backups.restoreBackup(id)).rejects.toMatchObject({ code: 'bad_request' });
    expect(stop).not.toHaveBeenCalled();
  });

  it('cancels a queued check without consuming an archive slot or leaving a claim', async () => {
    const { id } = await archived();
    const gatekeeper = gate();
    const held = [
      storage.withArchiveSlot(() => gatekeeper.promise),
      storage.withArchiveSlot(() => gatekeeper.promise),
    ];
    const controller = new AbortController();
    const job = backups.verifyBackup(SERVER_ID, id, controller.signal);
    try {
      await expect(backups.verifyBackup(SERVER_ID, id)).rejects.toMatchObject({ code: 'conflict' });
      controller.abort();
      await expect(job).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      gatekeeper.open();
      await Promise.allSettled([...held, job]);
    }
    await expect(backups.verifyBackup(SERVER_ID, id)).resolves.toMatchObject({ bytes: 7 });
  });

  it('does not certify a stale backup after its disk allocation changes mid-check', async () => {
    const { id } = await archived();
    const verify = storage.verifyServerArchive;
    vi.spyOn(storage, 'verifyServerArchive').mockImplementationOnce(async (...args) => {
      const result = await verify(...args);
      await prisma.server.update({ where: { id: SERVER_ID }, data: { diskMb: 1024 } });
      return result;
    });
    await expect(backups.verifyBackup(SERVER_ID, id)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('checks a download against its recorded digest without losing the original or changing history', async () => {
    const { id, file } = await archived();
    const row = await backups.getBackup(id);
    const damaged = await readFile(file);
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
    await writeFile(file, damaged);
    await expect(backups.getBackupDownload(SERVER_ID, id)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringMatching(/checksum/),
    });
    expect(await backups.getBackup(id)).toEqual(row);
    expect(await readFile(file)).toEqual(damaged);
    await prisma.backup.update({ where: { id }, data: { sizeBytes: 2n ** 53n } });
    await expect(backups.getBackupDownload(SERVER_ID, id)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringMatching(/size/),
    });
    await prisma.backup.update({
      where: { id },
      data: { checksum: 'invalid', sizeBytes: row.sizeBytes },
    });
    await expect(backups.getBackupDownload(SERVER_ID, id)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('streams the opened archive through a rename and refuses changed length before sending headers', async () => {
    const { id, file } = await archived();
    const original = await readFile(file);
    const download = await backups.getBackupDownload(SERVER_ID, id);
    await rename(file, file + '.rotated');
    await writeFile(file, 'wrong file');
    expect(download.sizeBytes).toBe(original.length);
    expect(await buffer(download.stream)).toEqual(original);
    await expect(backups.getBackupDownload(SERVER_ID, id)).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(backups.verifyBackup(SERVER_ID, id)).rejects.toMatchObject({ code: 'conflict' });
    await rename(file + '.rotated', file);
    await prisma.backup.update({ where: { id }, data: { sizeBytes: null } });
    expect(await buffer((await backups.getBackupDownload(SERVER_ID, id)).stream)).toEqual(original);
    await expect(backups.verifyBackup(SERVER_ID, id)).resolves.toMatchObject({ bytes: 7 });
  });

  it.each(['leaf', 'directory', 'hardlink'])(
    'blocks a linked %s on both download and verification',
    async (kind) => {
      const { id, file } = await archived();
      const original = kind === 'directory' ? path.dirname(file) : file;
      await rename(original, original + '.moved');
      if (kind === 'hardlink') await link(original + '.moved', original);
      else await symlink(original + '.moved', original);
      await expect(backups.getBackupDownload(SERVER_ID, id)).rejects.toBeInstanceOf(PlatterError);
      await expect(backups.verifyBackup(SERVER_ID, id)).rejects.toBeInstanceOf(PlatterError);
    },
  );
});

describe('creating a backup', () => {
  it('does not queue a snapshot when deletion wins during the mount check', async () => {
    await seedServer();
    const mount = vi
      .spyOn(MockDriver.prototype, 'assertDataMount')
      .mockImplementationOnce(async () => {
        await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'deleting' } });
      });
    try {
      await expect(backups.createBackup(SERVER_ID)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      expect(await prisma.backup.count()).toBe(0);
    } finally {
      mount.mockRestore();
    }
  });

  it('does not claim a completed archive after server deletion starts', async () => {
    await seedServer();
    const { id } = await backups.createBackup(SERVER_ID);
    expect(await settle(id)).toBe('completed');
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'deleting' } });
    const slot = vi.spyOn(storage, 'withArchiveSlot');
    try {
      await expect(backups.restoreBackup(id)).rejects.toMatchObject({ code: 'invalid_state' });
      expect(slot).not.toHaveBeenCalled();
      expect((await backups.getBackup(id)).status).toBe('completed');
    } finally {
      slot.mockRestore();
    }
  });

  it('writes an archive and honours the ignore list', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID, { ignore: ['*.log'] });
    expect(await settle(row.id)).toBe('completed');

    const completed = await prisma.backup.findUniqueOrThrow({ where: { id: row.id } });
    expect(completed.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(completed.sizeBytes)).toBeGreaterThan(0);
    const archive = await readFile(path.join(serverBackupDir(SERVER_ID), row.id + '.tar.gz'));
    expect(Number(completed.sizeBytes)).toBe(archive.length);
    expect(completed.checksum).toBe(createHash('sha256').update(archive).digest('hex'));
    await backups.restoreBackup(row.id, { truncate: true });
    expect(await readdir(serverDataDir(SERVER_ID))).toEqual(['world']);
    expect(await readdir(serverBackupDir(SERVER_ID))).toEqual([`${row.id}.tar.gz`]);
  });

  /**
   * Retention only ever rotated *automatic* backups, so `backups.create` was an unbounded
   * write primitive against the node's disk. This is not retention — it deletes nothing —
   * it is the point at which Platter refuses and asks the operator to choose.
   */
  it('refuses past the per-server ceiling instead of filling the disk', async () => {
    await seedServer();
    const rows = await prisma.backup.createMany({
      data: Array.from({ length: 50 }, (_, index) => ({
        id: `bak_ceiling_${String(index).padStart(3, '0')}`,
        serverId: SERVER_ID,
        name: `manual ${index}`,
        status: 'completed',
        automatic: false,
        locked: false,
      })),
    });
    expect(rows.count).toBe(50);

    const error = await backups
      .createBackup(SERVER_ID)
      .then(() => null)
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PlatterError);
    expect((error as PlatterError).code).toBe('conflict');
    expect(await prisma.backup.count({ where: { serverId: SERVER_ID } })).toBe(50);
  });
});

// =======================================================================================

describe('configured Modrinth pack at snapshot time', () => {
  const app = Fastify({ logger: false });
  afterAll(() => app.close());
  const variables = {
    TYPE: 'MODRINTH',
    VERSION: '1.21.1',
    MODRINTH_LOADER: 'fabric',
    MODRINTH_MODPACK: 'Pack1234',
    MODRINTH_VERSION: 'Older123',
    EULA: 'true',
    RCON_PASSWORD: 'fixture-private-value',
  };
  const server = () => prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } });

  it('captures the pin after waiting for an archive slot and never repins during restore', async () => {
    const { stageModrinthPack } = await import('../servers.js');
    await seedServer();
    const packActor = await createPackActor(OWNER_ID);
    const before = await prisma.server.update({
      where: { id: SERVER_ID },
      data: { blueprintKey: 'minecraft-java', variables: JSON.stringify(variables) },
    });
    const release = gate();
    const busy = [1, 2].map(() => storage.withArchiveSlot(() => release.promise));
    const pin = {
      projectId: variables.MODRINTH_MODPACK,
      versionId: 'Newer123',
      gameVersion: variables.VERSION,
      loader: variables.MODRINTH_LOADER,
    };
    const row = await backups.createBackup(SERVER_ID, { automatic: true });
    try {
      expect(backups.toBackupWire(row).configuredModpack).toBeNull();
      await stageModrinthPack(before, pin, app.log, packActor);
    } finally {
      release.open();
      await Promise.all(busy);
    }
    expect(await settle(row.id)).toBe('completed');
    const saved = await backups.getBackup(row.id);
    expect(backups.toBackupWire(saved).configuredModpack).toEqual({
      project: pin.projectId,
      version: pin.versionId,
    });
    expect(Object.values(saved).join(' ')).not.toContain(variables.RCON_PASSWORD);
    await stageModrinthPack(
      await server(),
      { ...pin, versionId: variables.MODRINTH_VERSION },
      app.log,
      packActor,
    );
    const current = await server();
    await backups.restoreBackup(row.id, { truncate: true });
    expect((await server()).variables).toBe(current.variables);
    expect((await backups.getBackup(row.id)).modrinthVersionId).toBe(pin.versionId);
  });

  it('omits legacy, ambiguous, private and unrelated values without failing a backup', async () => {
    await seedServer();
    for (const [blueprintKey, raw] of [
      [BLUEPRINT.key, JSON.stringify(variables)],
      ['minecraft-java', 'broken-json'],
      ...[
        { TYPE: 'PAPER' },
        { VERSION: 'LATEST' },
        { MODRINTH_LOADER: '' },
        { MODRINTH_MODPACK: 'legacy-slug' },
        { MODRINTH_MODPACK: 'https://modrinth.com/modpack/Pack1234?key=private' },
        { MODRINTH_MODPACK: 'https://modrinth.com/modpack/Pack1234/version/Other123' },
        { MODRINTH_VERSION: '1.0.0' },
        { MODRINTH_VERSION: 'SNAPSHOT' },
        { MODRINTH_VERSION: 'Older123?key=private' },
        { MODRINTH_VERSION: null },
      ].map((patch) => ['minecraft-java', JSON.stringify({ ...variables, ...patch })]),
    ]) {
      await prisma.server.update({
        where: { id: SERVER_ID },
        data: { blueprintKey, variables: raw },
      });
      const { id } = await backups.createBackup(SERVER_ID);
      expect(await settle(id)).toBe('completed');
      const saved = await backups.getBackup(id);
      expect(saved.modrinthProjectId).toBeNull();
      expect(saved.modrinthVersionId).toBeNull();
      expect(backups.toBackupWire(saved).configuredModpack).toBeNull();
    }
  });
});

describe('deleting a server', () => {
  /**
   * `Backup` rows cascade off the server's foreign key, so the database forgets the
   * archives exist. Nothing in the product could then find or reclaim them: unbounded disk
   * growth, and a retention failure — an archive holds the world and the rendered blueprint
   * files, which for Minecraft means `server.properties` with the RCON password in the clear.
   */
  it('takes the backup archives with it', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    expect(await readdir(serverBackupDir(SERVER_ID))).toHaveLength(1);

    await lifecycle.deleteServer(SERVER_ID);

    await expect(readdir(serverBackupDir(SERVER_ID))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readdir(serverDataDir(SERVER_ID))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await prisma.backup.count()).toBe(0);
  });

  it('still deletes cleanly for a server that never had a backup', async () => {
    await seedServer();
    await expect(lifecycle.deleteServer(SERVER_ID)).resolves.toBeUndefined();
    expect(await prisma.server.count()).toBe(0);
  });
});

// =======================================================================================

describe('restoring a backup', () => {
  it('publishes a missing game directory only after the whole restore succeeds', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    const root = serverDataDir(SERVER_ID);
    const original = root + '.saved';
    await rename(root, original);
    const archive = path.join(serverBackupDir(SERVER_ID), row.id + '.tar.gz');
    const bytes = await readFile(archive);
    await writeFile(archive, bytes.subarray(0, bytes.length - 6));

    await expect(backups.restoreBackup(row.id)).rejects.toThrow();
    expect((await backups.getBackup(row.id)).lastRestoredAt).toBeNull();
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lifecycle.startServer(SERVER_ID)).rejects.toMatchObject({ code: 'invalid_state' });
    await writeFile(archive, bytes);
    await backups.restoreBackup(row.id);
    expect(await readFile(path.join(root, 'world', 'level.dat'), 'utf8')).toBe('a world');
    expect(await readFile(path.join(original, 'world', 'level.dat'), 'utf8')).toBe('a world');
  });

  it('does not create any game directory through a linked or absent servers parent', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    const parent = path.dirname(serverDataDir(SERVER_ID));
    await rename(parent, parent + '.saved');
    const other = parent + '.unrelated';
    await mkdir(other);
    await symlink(other, parent);
    await expect(backups.restoreBackup(row.id, { truncate: true })).rejects.toThrow();
    expect(await readdir(other)).toEqual([]);

    await rm(parent);
    await expect(backups.restoreBackup(row.id, { truncate: true })).rejects.toThrow();
    await expect(readdir(parent)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await backups.getBackup(row.id)).lastRestoredAt).toBeNull();
  });

  it('checks the current daemon before making a backup or stopping the game for restore', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'running' } });
    const mount = vi
      .spyOn(MockDriver.prototype, 'assertDataMount')
      .mockRejectedValue(new PlatterError('invalid_state', 'Wrong mount'));
    try {
      await expect(backups.createBackup(SERVER_ID)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      await expect(backups.restoreBackup(row.id, { truncate: true })).rejects.toMatchObject({
        code: 'invalid_state',
      });
      expect(mount).toHaveBeenCalledTimes(2);
      expect((await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } })).status).toBe(
        'running',
      );
      expect(
        await prisma.auditLog.count({ where: { action: 'backup.restored', targetId: row.id } }),
      ).toBe(0);
    } finally {
      mount.mockRestore();
    }
  });

  it('cancels a queued crash restart when the restore succeeds', async () => {
    await seedServer();
    await prisma.server.update({ where: { id: SERVER_ID }, data: { autoRestart: true } });
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    await lifecycle.startServer(SERVER_ID);
    const driver = await getDriver(NODE_ID);
    if (!isMockDriver(driver)) throw new Error('expected mock driver');
    driver.crash(SERVER_ID, { message: 'Process exited' });
    const now = Date.now();
    await lifecycle.superviseOnce(now);
    expect((await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } })).status).toBe(
      'crashed',
    );
    await backups.restoreBackup(row.id, { truncate: true });
    await lifecycle.superviseOnce(now + 60_000);
    expect((await driver.inspect(SERVER_ID)).running).toBe(false);
  });

  it('keeps a busy backup available for retry when a file edit overlaps the restore', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    await expect(
      withDataEdit(SERVER_ID, () => backups.restoreBackup(row.id, { truncate: true })),
    ).rejects.toMatchObject({
      code: 'invalid_state',
      retryable: true,
    });
    expect((await backups.getBackup(row.id)).status).toBe('completed');
    await expect(backups.restoreBackup(row.id)).resolves.toMatchObject({ stoppedServer: false });
  });

  it('overlays files by default and removes unrelated ones only on explicit replacement', async () => {
    await seedServer();
    const root = serverDataDir(SERVER_ID);
    const row = await backups.createBackup(SERVER_ID, { ignore: ['*.log'] });
    expect(await settle(row.id)).toBe('completed');
    await writeFile(path.join(root, 'world', 'level.dat'), 'changed');
    await writeFile(path.join(root, 'custom.txt'), 'unrelated');
    expect(await measureDiskUsage(root)).toBe(7 + 5 + 9);
    expect((await backups.getBackup(row.id)).lastRestoredAt).toBeNull();
    const since = Date.now();
    await prisma.server.update({ where: { id: SERVER_ID }, data: { modpackBoot: 'previous' } });
    await backups.restoreBackup(row.id);
    expect(
      (await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } })).modpackBoot,
    ).toBeNull();
    const merged = await backups.getBackup(row.id);
    expect(merged.lastRestoredAt?.getTime()).toBeGreaterThanOrEqual(since);
    expect(backups.toBackupWire(merged).lastRestoredAt).toBe(merged.lastRestoredAt?.toISOString());
    expect(await readFile(path.join(root, 'world', 'level.dat'), 'utf8')).toBe('a world');
    expect(await readFile(path.join(root, 'custom.txt'), 'utf8')).toBe('unrelated');
    expect(await readFile(path.join(root, 'server.log'), 'utf8')).toBe('a log');
    expect(await measureDiskUsage(root)).toBe(7 + 5 + 9);
    await prisma.backup.update({ where: { id: row.id }, data: { lastRestoredAt: new Date(0) } });
    await backups.restoreBackup(row.id, { truncate: true });
    const replaced = await backups.getBackup(row.id);
    expect(replaced.lastRestoredAt?.getTime()).toBeGreaterThanOrEqual(since);
    expect(replaced.completedAt).toEqual(merged.completedAt);
    expect(await readdir(root)).toEqual(['world']);
    expect(await measureDiskUsage(root)).toBe(7);
  });

  it('leaves the live tree intact even if a checksum-valid archive fails late in extraction', async () => {
    await seedServer();
    const root = serverDataDir(SERVER_ID);
    const file = path.join(root, 'world', 'level.dat');
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    const archive = path.join(serverBackupDir(SERVER_ID), row.id + '.tar.gz');
    const original = await readFile(archive);
    const broken = original.subarray(0, original.length - 6);
    await writeFile(archive, broken);
    await prisma.backup.update({
      where: { id: row.id },
      data: { checksum: createHash('sha256').update(broken).digest('hex') },
    });
    await writeFile(file, 'after backup');
    for (const truncate of [false, true]) {
      await prisma.server.update({ where: { id: SERVER_ID }, data: { modpackBoot: 'previous' } });
      await expect(backups.restoreBackup(row.id, { truncate })).rejects.toMatchObject({
        code: 'bad_request',
      });
      expect(
        (await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } })).modpackBoot,
      ).toBeNull();
      expect(await readFile(file, 'utf8')).toBe('after backup');
      expect((await backups.getBackup(row.id)).status).toBe('completed');
      expect(
        (await readdir(path.dirname(root))).filter((name) => name.startsWith('.platter-restore-')),
      ).toEqual([]);
    }
  });

  it('verifies integrity before stopping a running server and again in the offline worker', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    await prisma.backup.update({ where: { id: row.id }, data: { checksum: '0'.repeat(64) } });
    const file = path.join(serverDataDir(SERVER_ID), 'world', 'level.dat');
    await writeFile(file, 'live');
    for (const status of ['running', 'offline']) {
      await prisma.server.update({ where: { id: SERVER_ID }, data: { status } });
      await expect(backups.restoreBackup(row.id, { truncate: true })).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(await readFile(file, 'utf8')).toBe('live');
      expect((await backups.getBackup(row.id)).lastRestoredAt).toBeNull();
      expect((await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } })).status).toBe(
        status,
      );
    }
  });

  it('refuses a drifting driver even when the stored state says offline', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    const driver = await getDriver(NODE_ID);
    const absent = await driver.inspect(SERVER_ID);
    vi.spyOn(driver, 'inspect').mockResolvedValueOnce({
      ...absent,
      state: 'running',
      exists: true,
      running: true,
    });
    await expect(backups.restoreBackup(row.id, { truncate: true })).rejects.toMatchObject({
      code: 'invalid_state',
    });
    expect((await backups.getBackup(row.id)).status).toBe('completed');
  });

  it('limits the complete merged tree to the disk quota before publishing', async () => {
    await seedServer();
    const file = path.join(serverDataDir(SERVER_ID), 'large.bin');
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    await prisma.server.update({ where: { id: SERVER_ID }, data: { diskMb: 1 } });
    await writeFile(file, Buffer.alloc(1024 * 1024));
    await expect(backups.restoreBackup(row.id)).rejects.toMatchObject({
      code: 'insufficient_resources',
    });
    expect((await readFile(file)).length).toBe(1024 * 1024);
    await expect(backups.restoreBackup(row.id, { truncate: true })).resolves.toEqual({
      stoppedServer: false,
    });
  });

  it('rejects linked entries during creation and safely retries with an exclusion', async () => {
    await seedServer();
    const root = serverDataDir(SERVER_ID);
    await symlink(path.join(root, 'world'), path.join(root, 'alias'));
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('failed');
    expect(await readdir(serverBackupDir(SERVER_ID))).toEqual([]);
    const ok = await backups.createBackup(SERVER_ID, { ignore: ['alias'] });
    expect(await settle(ok.id)).toBe('completed');
    await expect(backups.restoreBackup(ok.id)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readFile(path.join(root, 'alias', 'level.dat'), 'utf8')).toBe('a world');
    await expect(backups.restoreBackup(ok.id, { truncate: true })).resolves.toEqual({
      stoppedServer: false,
    });
    expect(await readdir(root)).not.toContain('alias');
  });

  it('keeps the row when the archive directory becomes a link and allows a safe retry', async () => {
    await seedServer();
    const { id } = await backups.createBackup(SERVER_ID, {});
    expect(await settle(id)).toBe('completed');
    const directory = serverBackupDir(SERVER_ID);
    const moved = directory + '-moved';
    await rename(directory, moved);
    try {
      await symlink(moved, directory);
      await expect(backups.deleteBackup(id)).rejects.toBeInstanceOf(Error);
      expect((await backups.getBackup(id)).status).toBe('completed');
      expect(await readdir(moved)).toEqual([id + '.tar.gz']);
    } finally {
      await rm(directory, { force: true });
      await rename(moved, directory);
    }
    await backups.deleteBackup(id);
    expect(await readdir(directory)).toEqual([]);
  });

  it('can delete a completed backup record after the archive goes missing', async () => {
    await seedServer();
    const { id } = await backups.createBackup(SERVER_ID, {});
    expect(await settle(id)).toBe('completed');
    await rm(path.join(serverBackupDir(SERVER_ID), id + '.tar.gz'));
    await backups.deleteBackup(id);
    await expect(backups.getBackup(id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('leaves a replacement stage in place when the game status check returns', async () => {
    await seedServer();
    const archive = storage.createServerArchive;
    vi.spyOn(storage, 'createServerArchive').mockImplementationOnce(async (input) => {
      const result = await archive(input);
      await rename(input.archive, input.archive + '-held');
      await writeFile(input.archive, 'unrelated file');
      return result;
    });
    try {
      const { id } = await backups.createBackup(SERVER_ID);
      expect(await settle(id)).toBe('failed');
      const directory = serverBackupDir(SERVER_ID);
      const staged = path.join(directory, id + '.tar.gz.part');
      expect(await readFile(staged, 'utf8')).toBe('unrelated file');
      expect(await readdir(directory)).not.toContain(id + '.tar.gz');
      await backups.deleteBackup(id);
      expect(await readFile(staged, 'utf8')).toBe('unrelated file');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('respects a lock committed after rotation selected an automatic snapshot', async () => {
    await seedServer();
    const { backupId: id } = await backups.createScheduledBackup(SERVER_ID, null, false);
    const stale = await backups.getBackup(id);
    expect(stale.status).toBe('completed');
    expect(stale.locked).toBe(false);
    const file = path.join(serverBackupDir(SERVER_ID), id + '.tar.gz');
    const bytes = await readFile(file);
    await prisma.backup.createMany({
      data: Array.from({ length: 9 }, (_, i) => ({
        id: 'bak_new' + i,
        serverId: SERVER_ID,
        name: 'newer',
        automatic: true,
        status: 'completed',
        createdAt: new Date(stale.createdAt.getTime() + 1 + i),
      })),
    });
    // Interleave the lock after SQLite selected the candidates but before
    // the rotator claims the first row for deletion.
    const find = prisma.backup.findMany.bind(prisma.backup);
    const select = vi.spyOn(prisma.backup, 'findMany');
    try {
      select.mockImplementationOnce(async (options) => {
        const selected = await find(options);
        await backups.setBackupLocked(id, true);
        return selected;
      });
      expect((await backups.createScheduledBackup(SERVER_ID, null, false)).error).toBeNull();
      expect((await backups.getBackup(id)).locked).toBe(true);
      expect(await readFile(file)).toEqual(bytes);

      // Rotation wins once unlocked. A late lock cannot resurrect it.
      await backups.setBackupLocked(id, false);
      expect((await backups.createScheduledBackup(SERVER_ID, null, false)).error).toBeNull();
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(backups.setBackupLocked(id, true)).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      select.mockRestore();
    }
  });

  it('never unlinks a locked or busy backup and still allows a later delete', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID, { locked: true });
    expect(await settle(row.id)).toBe('completed');
    await expect(backups.deleteBackup(row.id)).rejects.toMatchObject({ code: 'conflict' });
    await backups.setBackupLocked(row.id, false);
    await prisma.backup.update({ where: { id: row.id }, data: { status: 'restoring' } });
    await expect(backups.deleteBackup(row.id)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(await readdir(serverBackupDir(SERVER_ID))).toEqual([row.id + '.tar.gz']);
    await prisma.backup.update({ where: { id: row.id }, data: { status: 'completed' } });
    await backups.deleteBackup(row.id);
    expect(await readdir(serverBackupDir(SERVER_ID))).toEqual([]);
  });

  it('puts the archived files back', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');

    await writeFile(path.join(serverDataDir(SERVER_ID), 'world', 'level.dat'), 'corrupted');
    await backups.restoreBackup(row.id, { truncate: true });

    const restored = await readdir(path.join(serverDataDir(SERVER_ID), 'world'));
    expect(restored).toContain('level.dat');
    expect(await readFile(path.join(serverDataDir(SERVER_ID), 'world', 'level.dat'), 'utf8')).toBe(
      'a world',
    );
  });

  /**
   * The finding: `restoreBackup` claimed the *backup* row atomically and took nothing at all
   * on the *server*, while `offline: ['start']` makes a concurrent start perfectly legal.
   * On a real world — minutes of extraction rather than milliseconds — a scheduled start,
   * the crash supervisor's auto-restart or a second operator boots the game onto a directory
   * that has just been emptied and is still being repopulated.
   *
   * Driven from the lock's own side rather than by racing two calls: holding the server lock
   * is exactly what a start, a restart or the crash supervisor does, and it is the only way
   * to pin the window deterministically. Before the fix the restore ignored the lock entirely
   * and emptied the directory while it was held, which is what the middle assertion catches.
   */
  it('waits for the server lock before it touches the data directory', async () => {
    await seedServer();
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');

    const held = gate();
    const holder = lifecycle.withServerLock(SERVER_ID, () => held.promise);

    let settled = false;
    const restore = backups.restoreBackup(row.id, { truncate: true }).then((result) => {
      settled = true;
      return result;
    });
    await tick();

    // The lock is still held, so the restore may not have finished — and nothing may have
    // been removed yet either. Without the lock both of these are already false by now.
    expect(settled).toBe(false);
    expect(await readdir(serverDataDir(SERVER_ID))).toEqual(
      expect.arrayContaining(['server.log', 'world']),
    );

    held.open();
    await holder;
    await expect(restore).resolves.toMatchObject({ stoppedServer: false });
    expect(await readdir(path.join(serverDataDir(SERVER_ID), 'world'))).toContain('level.dat');
  });

  it('makes a backup wait for the same lock, so it cannot archive a half-restored world', async () => {
    await seedServer();

    const held = gate();
    const holder = lifecycle.withServerLock(SERVER_ID, () => held.promise);

    const row = await backups.createBackup(SERVER_ID);
    await tick();

    // Queued backups stay pending until the server lock allows archive creation.
    const midway = await prisma.backup.findUniqueOrThrow({ where: { id: row.id } });
    expect(midway.status).toBe('pending');
    expect(await readdir(serverBackupDir(SERVER_ID)).catch(() => [])).toEqual([]);

    held.open();
    await holder;
    expect(await settle(row.id)).toBe('completed');
    expect(await readdir(serverBackupDir(SERVER_ID))).toEqual([`${row.id}.tar.gz`]);
  });
});

describe('restore shutdown and claim recovery', () => {
  async function prepared() {
    await seedServer();
    const { id } = await backups.createBackup(SERVER_ID);
    expect(await settle(id)).toBe('completed');
    const live = path.join(serverDataDir(SERVER_ID), 'world', 'level.dat');
    await writeFile(live, 'changed');
    return { id, live };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await backups.drainBackupJobs();
    await backups.recoverInterruptedBackups({ warn: vi.fn() });
  });

  it('aborts queued manual verification before draining other jobs', async () => {
    const { id } = await prepared();
    const block = gate();
    const held = [
      storage.withArchiveSlot(() => block.promise),
      storage.withArchiveSlot(() => block.promise),
    ];
    try {
      const check = backups.verifyBackup(SERVER_ID, id);
      const drain = backups.drainBackupJobs();
      await expect(check).rejects.toMatchObject({ code: 'invalid_state' });
      await drain;
    } finally {
      block.open();
      await Promise.allSettled(held);
    }
  });

  it('stops a running read-only scan during shutdown, without changing backup state', async () => {
    const { id } = await prepared();
    const entered = gate();
    const worker = vi.spyOn(storage, 'verifyServerArchive').mockImplementationOnce(
      (_input, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          entered.open();
        }),
    );
    const check = backups.verifyBackup(SERVER_ID, id);
    await entered.promise;
    const drain = backups.drainBackupJobs();
    await expect(check).rejects.toMatchObject({ code: 'invalid_state' });
    await drain;
    expect(worker.mock.calls[0]![1]?.aborted).toBe(true);
    expect((await backups.getBackup(id)).status).toBe('completed');
  });

  it.each(['archive slot', 'server lock'] as const)(
    'cancels a restore queued for a %s without touching the game',
    async (queue) => {
      const { id, live } = await prepared();
      const gatekeeper = gate();
      const holders =
        queue === 'archive slot'
          ? [
              storage.withArchiveSlot(() => gatekeeper.promise),
              storage.withArchiveSlot(() => gatekeeper.promise),
            ]
          : [lifecycle.withServerLock(SERVER_ID, () => gatekeeper.promise)];
      const queued =
        queue === 'archive slot'
          ? vi.spyOn(storage, 'withArchiveSlot')
          : vi.spyOn(lifecycle, 'withServerLock');
      const mount = vi.spyOn(MockDriver.prototype, 'assertDataMount');
      const restore = backups.restoreBackup(id);
      try {
        await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce(), { timeout: 10_000 });
        const shutdown = backups.drainBackupJobs();
        await expect(backups.restoreBackup('bak_missing')).rejects.toMatchObject({
          code: 'invalid_state',
        });
        gatekeeper.open();
        await expect(restore).rejects.toMatchObject({ code: 'invalid_state' });
        await shutdown;
        expect(mount).not.toHaveBeenCalled();
        expect((await backups.getBackup(id)).status).toBe('completed');
        expect(await readFile(live, 'utf8')).toBe('changed');
      } finally {
        gatekeeper.open();
        await Promise.allSettled([...holders, restore]);
      }
    },
  );

  it('does not stop a running game if shutdown starts during the restore preflight', async () => {
    const { id, live } = await prepared();
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'running' } });
    const stop = vi.spyOn(lifecycle, 'stopServerHeldLock');
    const entered = gate();
    const hold = gate();
    vi.spyOn(MockDriver.prototype, 'assertDataMount').mockImplementationOnce(async () => {
      entered.open();
      await hold.promise;
    });
    const restore = backups.restoreBackup(id);
    try {
      await entered.promise;
      const shutdown = backups.drainBackupJobs();
      hold.open();
      await expect(restore).rejects.toMatchObject({ code: 'invalid_state' });
      await shutdown;
      expect(stop).not.toHaveBeenCalled();
      expect(await readFile(live, 'utf8')).toBe('changed');
      expect((await backups.getBackup(id)).status).toBe('completed');
    } finally {
      hold.open();
      await Promise.allSettled([restore]);
    }
  });

  it('cancels before dispatch when shutdown starts while invalidating boot evidence', async () => {
    const { id, live } = await prepared();
    await prisma.server.update({ where: { id: SERVER_ID }, data: { modpackBoot: 'previous' } });
    const worker = vi.spyOn(storage, 'restoreServerFiles');
    const save = prisma.server.update.bind(prisma.server);
    let shutdown: Promise<void> | undefined;
    vi.spyOn(prisma.server, 'update').mockImplementationOnce(async (args) => {
      shutdown = backups.drainBackupJobs();
      return save(args);
    });
    await expect(backups.restoreBackup(id)).rejects.toMatchObject({ code: 'invalid_state' });
    await shutdown;
    expect(worker).not.toHaveBeenCalled();
    expect((await backups.getBackup(id)).status).toBe('completed');
    expect(await readFile(live, 'utf8')).toBe('changed');
  });

  it('drains a dispatched restore through publication and final claim release', async () => {
    const { id, live } = await prepared();
    const entered = gate();
    const publish = gate();
    const releasing = gate();
    const release = gate();
    const run = storage.restoreServerFiles;
    vi.spyOn(storage, 'restoreServerFiles').mockImplementationOnce(async (input) => {
      entered.open();
      await publish.promise;
      const result = await run(input);
      const save = prisma.backup.updateMany.bind(prisma.backup);
      vi.spyOn(prisma.backup, 'updateMany').mockImplementationOnce(async (args) => {
        await expect(lifecycle.withIdleServerLock(SERVER_ID, async () => {})).rejects.toMatchObject(
          { code: 'invalid_state' },
        );
        return save(args);
      });
      return result;
    });
    const update = prisma.backup.update.bind(prisma.backup);
    vi.spyOn(prisma.backup, 'update').mockImplementationOnce(async (args) => {
      releasing.open();
      await release.promise;
      return update(args);
    });
    const restore = backups.restoreBackup(id);
    try {
      await entered.promise;
      const drained = vi.fn();
      const shutdown = backups.drainBackupJobs().then(drained);
      expect((await backups.getBackup(id)).lastRestoredAt).toBeNull();
      publish.open();
      await Promise.race([releasing.promise, restore]);
      expect(drained).not.toHaveBeenCalled();
      expect((await backups.getBackup(id)).status).toBe('restoring');
      expect((await backups.getBackup(id)).lastRestoredAt).toBeInstanceOf(Date);
      expect(await readFile(live, 'utf8')).toBe('a world');
      release.open();
      await shutdown;
      expect(drained).toHaveBeenCalledOnce();
      expect((await backups.getBackup(id)).status).toBe('completed');
      await expect(restore).resolves.toEqual({ stoppedServer: false });
    } finally {
      publish.open();
      release.open();
      await Promise.allSettled([restore]);
    }
  });

  it('releases a claim even if reading the claimed row fails', async () => {
    const { id, live } = await prepared();
    vi.spyOn(prisma.backup, 'findUniqueOrThrow').mockRejectedValueOnce(new Error('lookup failed'));
    await expect(backups.restoreBackup(id)).rejects.toThrow('lookup failed');
    expect((await backups.getBackup(id)).status).toBe('completed');
    expect(await readFile(live, 'utf8')).toBe('changed');
  });

  it('retains the previous timestamp if a later restore fails', async () => {
    const { id } = await prepared();
    await backups.restoreBackup(id);
    const previous = (await backups.getBackup(id)).lastRestoredAt;
    expect(previous).toBeInstanceOf(Date);
    vi.spyOn(storage, 'restoreServerFiles').mockRejectedValueOnce(new Error('exchange failed'));
    await expect(backups.restoreBackup(id)).rejects.toThrow('exchange failed');
    expect((await backups.getBackup(id)).lastRestoredAt).toEqual(previous);
  });

  it('warns if recording the timestamp fails after publication and still returns success', async () => {
    const { id, live } = await prepared();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const run = storage.restoreServerFiles;
    vi.spyOn(storage, 'restoreServerFiles').mockImplementationOnce(async (input) => {
      const result = await run(input);
      vi.spyOn(prisma.backup, 'updateMany').mockRejectedValueOnce(new Error('private diagnostics'));
      return { ...result, warning: 'Previous world retained.' };
    });
    const result = await backups.restoreBackup(id);
    expect(result.warning).toContain('Previous world retained.');
    expect(result.warning).toContain('last restore time could not be recorded');
    expect(result.warning).not.toContain('private diagnostics');
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`Backup ${id}:`));
    expect(await backups.getBackup(id)).toMatchObject({
      status: 'completed',
      lastRestoredAt: null,
    });
    expect(await readFile(live, 'utf8')).toBe('a world');
  });

  it('reports both warnings when a committed restore cannot release its claim', async () => {
    const { id, live } = await prepared();
    const run = storage.restoreServerFiles;
    vi.spyOn(storage, 'restoreServerFiles').mockImplementationOnce(async (input) => ({
      ...(await run(input)),
      warning: 'Previous world retained.',
    }));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(prisma.backup, 'update').mockRejectedValueOnce(new Error('private diagnostics'));
    const result = await backups.restoreBackup(id);
    expect(result.warning).toContain('Previous world retained.');
    expect(result.warning).toContain('Restart Platter');
    expect(result.warning).not.toContain('private diagnostics');
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`release restore claim for ${id}`));
    expect((await backups.getBackup(id)).status).toBe('restoring');
    expect(await readFile(live, 'utf8')).toBe('a world');
  });
});

describe('snapshot integrity and interruption recovery', () => {
  async function activeGame() {
    await seedServer();
    await lifecycle.startServer(SERVER_ID);
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { blueprintKey: 'minecraft-java' },
    });
    return vi.spyOn(MockDriver.prototype, 'writeStdin').mockResolvedValue(undefined);
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['starting', 'stopping', 'restarting'])(
    'rejects a backup while the game is %s',
    async (status) => {
      const commands = await activeGame();
      await prisma.server.update({ where: { id: SERVER_ID }, data: { status } });
      await expect(backups.createBackup(SERVER_ID)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      expect(commands).not.toHaveBeenCalled();
      expect(await prisma.backup.count()).toBe(0);
    },
  );

  it.each([
    'not running',
    'unexpectedly live',
    'replaced',
    'restarting',
    'paused',
    'newer',
    'undated',
  ])('does not issue commands or publish when the container is %s', async (drift) => {
    const commands = await activeGame();
    const driver = await getDriver(NODE_ID);
    const live = await driver.inspect(SERVER_ID);
    if (drift === 'unexpectedly live') {
      await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'offline' } });
    } else if (drift === 'not running') {
      await driver.kill(SERVER_ID);
    } else {
      vi.spyOn(driver, 'inspect').mockResolvedValue({
        ...live,
        ...(drift === 'paused' && { state: 'paused' }),
        ...(drift === 'replaced' && { id: 'replacement' }),
        ...(drift === 'newer' && { startedAt: '2099-01-01T00:00:00Z' }),
        ...(drift === 'undated' && { startedAt: null }),
        restarting: drift === 'restarting',
      });
    }
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('failed');
    expect((await backups.getBackup(row.id)).error).toMatch(/stop the server/i);
    expect(commands).not.toHaveBeenCalled();
    expect(await readdir(serverBackupDir(SERVER_ID)).catch(() => [])).toEqual([]);
  });

  it('does not turn a queued offline backup into a live one', async () => {
    await seedServer();
    const held = gate();
    const holder = lifecycle.withServerLock(SERVER_ID, () => held.promise);
    const start = lifecycle.startServer(SERVER_ID);
    const row = await backups.createBackup(SERVER_ID).finally(held.open);
    await Promise.all([holder, start]);
    expect(await settle(row.id)).toBe('failed');
    expect((await backups.getBackup(row.id)).error).toMatch(/changed while the backup was queued/i);
  });

  it('does not publish or resume a different process if the game restarts mid-archive', async () => {
    const commands = await activeGame();
    const driver = await getDriver(NODE_ID);
    const live = await driver.inspect(SERVER_ID);
    const archive = storage.createServerArchive;
    vi.spyOn(storage, 'createServerArchive').mockImplementationOnce(async (options) => {
      const result = await archive(options);
      vi.spyOn(driver, 'inspect').mockResolvedValue({ ...live, startedAt: '2099-01-01T00:00:00Z' });
      return result;
    });
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('failed');
    expect((await backups.getBackup(row.id)).error).toContain('save-on');
    expect(commands.mock.calls.map(([, command]) => command)).toEqual([
      'save-off',
      'save-all flush',
    ]);
    expect(await readdir(serverBackupDir(SERVER_ID))).toEqual([]);
  });

  it('does not resume saving after a replacement container was reconciled on boot', async () => {
    const commands = await activeGame();
    await prisma.backup.create({
      data: {
        id: 'bak_previous',
        serverId: SERVER_ID,
        name: 'previous',
        status: 'running',
        createdAt: new Date(0),
      },
    });
    await backups.recoverInterruptedBackups({ warn: vi.fn() });
    expect(commands).not.toHaveBeenCalled();
    expect((await backups.getBackup('bak_previous')).error).toContain('save-on');
  });

  it('warns instead of sending save-on when startup sees a live container marked offline', async () => {
    const commands = await activeGame();
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'offline' } });
    await prisma.backup.create({
      data: { id: 'bak_drift', serverId: SERVER_ID, name: 'drift', status: 'running' },
    });
    const logger = { warn: vi.fn() };
    await backups.recoverInterruptedBackups(logger);
    expect(commands).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('save-on'));
    expect((await backups.getBackup('bak_drift')).error).toContain('save-on');
  });

  it('resumes saving before completing and drains jobs before shutdown', async () => {
    const commands = await activeGame();
    const resume = gate();
    commands.mockImplementation(async (_id, command) => {
      if (command === 'save-on') await resume.promise;
    });
    const row = await backups.createBackup(SERVER_ID);
    try {
      await vi.waitFor(() => expect(commands).toHaveBeenCalledWith(SERVER_ID, 'save-on'), {
        timeout: 10_000,
      });
      expect(commands.mock.calls.map(([, command]) => command)).toEqual([
        'save-off',
        'save-all flush',
        'save-on',
      ]);
      expect(
        getLogHub(SERVER_ID)
          .backlog()
          .some((line) => line.content.includes('fresh backup before upgrading')),
      ).toBe(true);
      expect((await backups.getBackup(row.id)).status).toBe('running');
      await expect(withDataEdit(SERVER_ID, async () => undefined)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      const shutdown = backups.drainBackupJobs();
      await expect(backups.createBackup(SERVER_ID)).rejects.toMatchObject({
        code: 'invalid_state',
      });
      resume.open();
      await shutdown;
      expect(await backups.getBackup(row.id)).toMatchObject({
        status: 'completed',
        error: expect.stringContaining('Recent saves may be missing'),
      });
    } finally {
      resume.open();
      await backups.drainBackupJobs();
      await backups.recoverInterruptedBackups({ warn: vi.fn() });
    }
  });

  it('reports a failed flush and re-enables saving even if the second command fails', async () => {
    const commands = await activeGame();
    commands.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('failed to flush'));
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('failed');
    expect(commands.mock.calls.map(([, command]) => command)).toEqual([
      'save-off',
      'save-all flush',
      'save-on',
    ]);
    expect(await readdir(serverBackupDir(SERVER_ID)).catch(() => [])).toEqual([]);
  });

  it.each([
    ['minecraft-java', 'save-off', 'save-all flush', 'save-on'],
    ['minecraft-bedrock', 'save hold', 'save query', 'save resume'],
  ])(
    'resumes %s after a concurrent save and preserves both recovery instructions',
    async (blueprintKey, pause, flush, resume) => {
      const commands = await activeGame();
      await prisma.server.update({ where: { id: SERVER_ID }, data: { blueprintKey } });
      commands.mockImplementation(async (_id, command) => {
        if (command === resume) throw new Error('PRIVATE daemon output');
      });
      const changed = 'Server files changed while archiving. Stop the game and retry the archive.';
      vi.spyOn(storage, 'createServerArchive').mockRejectedValueOnce(
        new PlatterError('conflict', changed),
      );
      const publish = vi.spyOn(storage, 'finishServerArchive');
      const { id } = await backups.createBackup(SERVER_ID);
      expect(await settle(id)).toBe('failed');
      expect(commands.mock.calls.map(([, command]) => command)).toEqual([pause, flush, resume]);
      expect(publish).not.toHaveBeenCalled();
      const row = await backups.getBackup(id);
      expect(row.error).toContain(changed);
      expect(row.error).toContain('Recent changes may be unsaved.');
      expect(row.error).toContain('run ' + resume);
      expect(row.error).not.toContain('PRIVATE');
      expect(row.checksum).toBeNull();
      expect(await readdir(serverBackupDir(SERVER_ID)).catch(() => [])).toEqual([]);
    },
  );

  it('persists both errors if a flush and resuming game saves fail together', async () => {
    const commands = await activeGame();
    commands.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('node offline'));
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('failed');
    const failure = (await backups.getBackup(row.id)).error;
    expect(failure).toContain('Could not pause game saving');
    expect(failure).toContain('Could not resume saving');
  });

  it('drains a preflight that started before shutdown without pausing the game', async () => {
    const commands = await activeGame();
    const held = gate();
    const entered = gate();
    vi.spyOn(MockDriver.prototype, 'assertDataMount').mockImplementation(async () => {
      entered.open();
      await held.promise;
    });
    const creating = backups.createBackup(SERVER_ID);
    await entered.promise;
    const drained = vi.fn();
    const drain = backups.drainBackupJobs().then(drained);
    try {
      await tick();
      expect(drained).not.toHaveBeenCalled();
      held.open();
      await expect(creating).rejects.toMatchObject({ code: 'invalid_state' });
      await drain;
      expect(commands).not.toHaveBeenCalled();
      expect(await prisma.backup.count()).toBe(0);
    } finally {
      held.open();
      await Promise.allSettled([creating, drain]);
      await backups.recoverInterruptedBackups({ warn: vi.fn() });
    }
  });

  it('keeps the archive with an operator warning when resuming fails', async () => {
    const commands = await activeGame();
    commands
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('resume failed'));
    const row = await backups.createBackup(SERVER_ID);
    expect(await settle(row.id)).toBe('completed');
    expect((await backups.getBackup(row.id)).error).toMatch(/resume saving/i);
  });

  it('preserves a published archive and both warnings when the final database update fails', async () => {
    const commands = await activeGame();
    commands
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('resume failed'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const update = prisma.backup.update.bind(prisma.backup);
    vi.spyOn(prisma.backup, 'update')
      .mockImplementationOnce(update)
      .mockRejectedValueOnce(new Error('private diagnostics'));
    const { id } = await backups.createBackup(SERVER_ID);
    expect(await settle(id)).toBe('failed');
    const archive = path.join(serverBackupDir(SERVER_ID), id + '.tar.gz');
    const bytes = await readFile(archive);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const error = (await backups.getBackup(id)).error;
    expect(error).toContain('preserve and verify');
    expect(error).toContain('resume saving');
    expect(error).not.toContain('private diagnostics');
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(hash));
    await backups.deleteBackup(id);
    expect(await readFile(archive)).toEqual(bytes);
  });

  it.each([
    ['minecraft-java', 'save-on'],
    ['minecraft-bedrock', 'save resume'],
  ])(
    'recovers interrupted %s jobs with one resume request and no replay',
    async (blueprintKey, resume) => {
      const commands = await activeGame();
      await prisma.server.update({ where: { id: SERVER_ID }, data: { blueprintKey } });
      await prisma.backup.createMany({
        data: ['pending', 'running', 'completed'].map((status) => ({
          id: 'bak_' + status,
          serverId: SERVER_ID,
          name: status,
          status,
        })),
      });
      const logger = { warn: vi.fn() };
      await backups.recoverInterruptedBackups(logger);
      await backups.recoverInterruptedBackups(logger);
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(commands.mock.calls).toEqual([[SERVER_ID, resume]]);
      const running = await backups.getBackup('bak_running');
      expect(running.status).toBe('failed');
      expect(running.error).toMatch(/interrupted.*asked.*unsaved/i);
      expect(running.error).toContain(resume);
      expect((await backups.getBackup('bak_pending')).error).not.toContain(resume);
      expect((await backups.getBackup('bak_pending')).status).toBe('failed');
      expect((await backups.getBackup('bak_completed')).status).toBe('completed');
      expect(await readdir(serverBackupDir(SERVER_ID)).catch(() => [])).toEqual([]);
    },
  );

  it.each(['.tar.gz.part', '.tar.gz'])(
    'preserves an existing %s on publication failure',
    async (extension) => {
      await seedServer();
      const held = gate();
      const holder = lifecycle.withServerLock(SERVER_ID, () => held.promise);
      const row = await backups.createBackup(SERVER_ID);
      const dir = serverBackupDir(SERVER_ID);
      const foreign = path.join(dir, row.id + extension);
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(foreign, 'existing');
      } finally {
        held.open();
        await holder;
      }
      expect(await settle(row.id)).toBe('failed');
      expect(await readFile(foreign, 'utf8')).toBe('existing');
      expect(await readdir(dir)).toEqual([path.basename(foreign)]);
      await backups.deleteBackup(row.id);
      expect(await readFile(foreign, 'utf8')).toBe('existing');
    },
  );

  it('rejects a backup during a pending file update before touching game saves', async () => {
    const commands = await activeGame();
    await withDataEdit(SERVER_ID, async () => {
      const row = await backups.createBackup(SERVER_ID);
      expect(await settle(row.id)).toBe('failed');
      expect((await backups.getBackup(row.id)).error).toMatch(/files are changing/i);
    });
    expect(commands).not.toHaveBeenCalled();
  });
});
