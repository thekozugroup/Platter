import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Deferred, withTimeout } from '../../lib/async.js';
import { serverBackupDir } from '../../lib/paths.js';
import * as storage from '../../lib/storage.js';
import * as backups from '../backups.js';
import type { ScheduleQueries } from '../../test/helpers.js';
import { testPaths } from '../../test/setup.js';
import { PlatterError, blueprintSchema, type Blueprint } from '@platter/shared';
import type * as Blueprints from '../blueprints.js';

/**
 * The cron dispatcher, end to end against the mock driver plus a real SQLite database —
 * the conditional-update claim the overlap guard relies on only exists there, and a fake
 * would just be testing the fake.
 */

const dataDir = path.join(testPaths.workdir, 'data');

const catalogue = vi.hoisted(() => new Map<string, unknown>());

/** Only the lookup is faked — everything a schedule actually drives (start/stop/command,
 * env rendering) is the real `services/lifecycle.ts`. */
vi.mock('../blueprints.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Blueprints>();
  return {
    ...actual,
    getBlueprint: (key: string): unknown => catalogue.get(key) ?? actual.getBlueprint(key),
  };
});

const { prisma } = await import('../../db.js');
const scheduleQueries: ScheduleQueries = prisma.schedule;
const { getDriver, resetDrivers } = await import('../../orchestration/registry.js');
const { resetLogHubs } = await import('../../orchestration/log-buffer.js');
const lifecycle = await import('../lifecycle.js');
const scheduler = await import('../scheduler.js');

const NODE_ID = 'nod_test';
const OWNER_ID = 'usr_test';
const SERVER_ID = 'srv_test';
const BLUEPRINT_KEY = 'test-game';

/** No ready pattern, so a `start` resolves straight to `running` — the boot watcher has
 * nothing to wait for and promotes it immediately. */
const BLUEPRINT: Blueprint = blueprintSchema.parse({
  key: BLUEPRINT_KEY,
  name: 'Test Game',
  game: 'Test',
  image: 'example/test:1',
  icon: { monogram: 'TG', hue: 200 },
  minMemoryMb: 512,
  recommendedMemoryMb: 1024,
  minDiskMb: 512,
  ports: [{ name: 'game', label: 'Game', containerPort: 25565, protocol: 'tcp', primary: true }],
  stop: { strategy: 'signal', signal: 'SIGTERM', timeoutSeconds: 5 },
});
catalogue.set(BLUEPRINT_KEY, BLUEPRINT);

interface SeedServerOptions {
  id?: string;
  status?: string;
}

async function seedServer(options: SeedServerOptions = {}): Promise<string> {
  const id = options.id ?? SERVER_ID;
  await prisma.server.create({
    data: {
      id,
      name: 'Test Server',
      blueprintKey: BLUEPRINT_KEY,
      nodeId: NODE_ID,
      ownerId: OWNER_ID,
      status: options.status ?? 'provisioning',
      memoryMb: 1024,
      diskMb: 2048,
      cpuCores: 0,
      autoStart: false,
      autoRestart: true,
    },
  });
  await prisma.allocation.create({
    data: {
      id: `alc_${id}`,
      nodeId: NODE_ID,
      hostIp: '0.0.0.0',
      hostPort: 25000,
      protocol: 'tcp',
      serverId: id,
      portName: 'game',
      primary: true,
    },
  });
  return id;
}

interface SeedScheduleOptions {
  id?: string;
  serverId?: string;
  name?: string;
  cron?: string;
  timezone?: string;
  action?: string;
  payload?: string | null;
  enabled?: boolean;
  onlyWhenOnline?: boolean;
  nextRunAt?: Date | null;
}

let scheduleCounter = 0;

function seedSchedule(options: SeedScheduleOptions = {}) {
  scheduleCounter += 1;
  return prisma.schedule.create({
    data: {
      id: options.id ?? `sch_test_${scheduleCounter}`,
      serverId: options.serverId ?? SERVER_ID,
      name: options.name ?? 'Test schedule',
      cron: options.cron ?? '0 3 * * *',
      timezone: options.timezone ?? 'UTC',
      action: options.action ?? 'command',
      payload: options.payload ?? 'say hi',
      enabled: options.enabled ?? true,
      onlyWhenOnline: options.onlyWhenOnline ?? true,
      nextRunAt: options.nextRunAt === undefined ? null : options.nextRunAt,
    },
  });
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('condition was never met');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForLastRun(id: string, timeoutMs = 3000): Promise<void> {
  await waitFor(async () => {
    const row = await prisma.schedule.findUnique({ where: { id } });
    return !!row?.lastRunAt && !scheduler.isActiveRun(row.lastRunStatus);
  }, timeoutMs);
}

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
});

beforeEach(async () => {
  await prisma.schedule.deleteMany();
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
  scheduler.stopScheduler();
  await scheduler.drainScheduleRuns();
  scheduler.resetSchedulerState();
  lifecycle.resetLifecycleState();
  resetLogHubs();
  resetDrivers();
  await rm(path.join(dataDir, 'servers'), { recursive: true, force: true });
});

afterAll(async () => {
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------

describe('computeNextRun', () => {
  it('returns the next occurrence strictly after `from`, not `from` itself', () => {
    const from = new Date('2026-01-01T03:00:00Z');
    const next = scheduler.computeNextRun('0 3 * * *', 'UTC', from);
    expect(next.toISOString()).toBe('2026-01-02T03:00:00.000Z');
  });

  it('is timezone-aware: the same wall-clock cron fires at a different UTC instant', () => {
    const from = new Date('2026-01-01T00:00:00Z');
    // 09:00 in Tokyo (UTC+9, no DST) is 00:00 UTC.
    const next = scheduler.computeNextRun('0 9 * * *', 'Asia/Tokyo', from);
    // `from` is already exactly 09:00 JST, and `next()` is exclusive, so the next
    // occurrence is the following day's 09:00 JST.
    expect(next.toISOString()).toBe('2026-01-02T00:00:00.000Z');
  });

  it('skips the wall-clock hour a spring-forward transition removes', () => {
    // America/New_York has no 2:00 AM on 2026-03-08 (its spring-forward day): the clock
    // jumps straight from 1:59:59 EST to 3:00:00 EDT. Asking from earlier that same day
    // must land on that real instant (07:00 UTC = 3:00 EDT), not on a "2am" that never
    // happens.
    const from = new Date('2026-03-08T00:00:00Z');
    const next = scheduler.computeNextRun('0 2 * * *', 'America/New_York', from);
    expect(next.toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });

  it('fires once, not twice, on the wall-clock hour a fall-back transition repeats', () => {
    // 1:00 AM occurs twice on America/New_York's fall-back day (once in EDT, once after
    // the clocks repeat it in EST). Asking from between those two repeats must land on
    // tomorrow, not today's second occurrence.
    const betweenTheTwoOneAms = new Date('2026-11-01T05:30:00Z');
    const next = scheduler.computeNextRun('0 1 * * *', 'America/New_York', betweenTheTwoOneAms);
    expect(next.toISOString()).toBe('2026-11-02T06:00:00.000Z');
  });

  it('rejects a cron expression it cannot parse', () => {
    expect(() => scheduler.computeNextRun('not a cron', 'UTC')).toThrow(PlatterError);
  });

  it('rejects an unrecognised timezone', () => {
    expect(() => scheduler.computeNextRun('0 3 * * *', 'Mars/Colony')).toThrow(PlatterError);
  });
});

describe('recomputeNextRun', () => {
  it('computes and persists nextRunAt for an enabled schedule', async () => {
    await seedServer();
    const row = await seedSchedule({ cron: '0 0 * * *', timezone: 'UTC' });

    const next = await scheduler.recomputeNextRun(row.id);

    const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
    expect(updated?.nextRunAt?.getTime()).toBe(next?.getTime());
  });

  it('clears nextRunAt for a disabled schedule instead of computing one', async () => {
    await seedServer();
    const row = await seedSchedule({ enabled: false, nextRunAt: new Date() });

    const next = await scheduler.recomputeNextRun(row.id);

    expect(next).toBeNull();
    expect((await prisma.schedule.findUnique({ where: { id: row.id } }))?.nextRunAt).toBeNull();
  });

  it('throws not_found for an id that does not exist', async () => {
    await expect(scheduler.recomputeNextRun('sch_missing')).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('startScheduler: missed-run catch-up', () => {
  it('fast-forwards an overdue schedule instead of running it', async () => {
    await seedServer({ status: 'offline' });
    const overdue = new Date(Date.now() - 60_000);
    const row = await seedSchedule({ cron: '0 0 1 1 *', timezone: 'UTC', nextRunAt: overdue });

    await scheduler.startScheduler({ intervalMs: 20 });
    // Long enough for the startup catch-up and at least one heartbeat to have happened.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
    expect(updated?.lastRunAt).toBeNull();
    expect(updated?.nextRunAt).not.toBeNull();
    expect(updated?.nextRunAt?.getTime()).toBeGreaterThan(Date.now());
  });
});

describe('automatic dispatch', () => {
  it('starts a due server through the tick loop and advances nextRunAt past it', async () => {
    await seedServer({ status: 'provisioning' });
    await lifecycle.installServer(SERVER_ID);
    expect((await prisma.server.findUnique({ where: { id: SERVER_ID } }))?.status).toBe('offline');

    // Start before inserting the row. Otherwise a slow insert can make the
    // schedule overdue at boot, when it is intentionally skipped.
    await scheduler.startScheduler({ intervalMs: 20 });
    const dueAt = new Date();
    const row = await seedSchedule({
      action: 'start',
      payload: null,
      cron: '0 0 * * *',
      timezone: 'UTC',
      nextRunAt: dueAt,
    });

    await waitForLastRun(row.id);

    const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
    expect(updated?.lastRunStatus).toBe('success');
    expect(updated?.nextRunAt?.getTime()).toBeGreaterThan(dueAt.getTime());

    expect((await prisma.server.findUnique({ where: { id: SERVER_ID } }))?.status).toBe('running');
  });

  it('disables a schedule whose cron can no longer be parsed, without stopping the loop', async () => {
    await seedServer({ status: 'offline' });
    const row = await seedSchedule({
      cron: 'not a cron',
      nextRunAt: new Date(Date.now() - 1000),
    });

    await scheduler.startScheduler({ intervalMs: 20 });
    await waitFor(async () => {
      const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
      return updated?.enabled === false;
    });

    const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
    expect(updated?.enabled).toBe(false);
    expect(updated?.nextRunAt).toBeNull();
    expect(updated?.lastRunStatus).toBe('failed');
  });
});

describe('a run that outlives its own next occurrence', () => {
  it('advances nextRunAt and goes back to sleep instead of spinning', async () => {
    await seedServer({ status: 'provisioning' });
    await lifecycle.installServer(SERVER_ID);

    // A run still going when the next occurrence falls due. The overlap guard used to
    // return *before* the conditional claim, leaving `nextRunAt` in the past — so
    // `armTimer` computed a zero delay and `tick` re-entered immediately, querying SQLite
    // in a tight loop for as long as the run took (a 90-minute backup, hourly).
    const driver = await getDriver(NODE_ID);
    const realStart = driver.start.bind(driver);
    const gate = new Deferred<void>();
    let gated = false;
    driver.start = async (id: string): Promise<void> => {
      if (!gated) {
        gated = true;
        await gate.promise;
      }
      await realStart(id);
    };

    // Due shortly *after* the loop starts: `startScheduler` fast-forwards anything already
    // overdue, which would hide the defect.
    const dueAt = new Date(Date.now() + 400);
    const row = await seedSchedule({
      action: 'start',
      payload: null,
      cron: '* * * * *',
      nextRunAt: dueAt,
    });

    let scans = 0;
    const delegate = prisma.schedule as unknown as { findMany: (...args: never[]) => unknown };
    const realFindMany = delegate.findMany.bind(prisma.schedule);

    try {
      await scheduler.runScheduleNow(row.id);
      await scheduler.startScheduler({ intervalMs: 100 });
      delegate.findMany = (...args: never[]): unknown => {
        scans += 1;
        return realFindMany(...args);
      };

      await waitFor(async () => {
        const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
        return (updated?.nextRunAt?.getTime() ?? 0) > dueAt.getTime();
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      // At a 100 ms heartbeat a sleeping loop scans a handful of times; the busy loop was
      // measured at roughly six milliseconds per iteration.
      expect(scans).toBeLessThan(15);
    } finally {
      delegate.findMany = realFindMany;
      gate.resolve(undefined);
      driver.start = realStart;
    }

    await waitForLastRun(row.id);
  });
});

describe('runScheduleNow', () => {
  it('throws not_found for an unknown schedule', async () => {
    await expect(scheduler.runScheduleNow('sch_missing')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('skips a command against an offline server rather than attempting it', async () => {
    await seedServer({ status: 'offline' });
    const row = await seedSchedule({ action: 'command', payload: 'say hi', onlyWhenOnline: true });

    await scheduler.runScheduleNow(row.id);
    await waitForLastRun(row.id);

    const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
    expect(updated?.lastRunStatus).toBe('skipped');
    expect(updated?.lastRunError).toMatch(/offline/i);
  });

  it('records an unconfirmed stop as failed, not skipped, without replay', async () => {
    await seedServer();
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID);
    const driver = await getDriver(NODE_ID);
    const stop = vi.spyOn(driver, 'stop').mockResolvedValueOnce(undefined);
    const row = await seedSchedule({ action: 'stop' });
    await scheduler.runScheduleNow(row.id);
    await waitForLastRun(row.id);
    const current = await prisma.schedule.findUniqueOrThrow({ where: { id: row.id } });
    expect(current.lastRunStatus).toBe('failed');
    expect(current.lastRunError).toMatch(/not confirmed a stop/i);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not move nextRunAt for a manual run', async () => {
    await seedServer({ status: 'offline' });
    const originalNext = new Date(Date.now() + 3_600_000);
    const row = await seedSchedule({ nextRunAt: originalNext });

    await scheduler.runScheduleNow(row.id);
    await waitForLastRun(row.id);

    const updated = await prisma.schedule.findUnique({ where: { id: row.id } });
    expect(updated?.nextRunAt?.getTime()).toBe(originalNext.getTime());
  });

  it('refuses to run a schedule that is already running', async () => {
    await seedServer({ status: 'offline' });
    const row = await seedSchedule({ action: 'command', payload: 'say hi' });

    await scheduler.runScheduleNow(row.id);
    await expect(scheduler.runScheduleNow(row.id)).rejects.toMatchObject({ code: 'conflict' });

    // Drains the first run so it cannot touch the database after the test (and the next
    // test's table cleanup) has moved on.
    await waitForLastRun(row.id);
  });
});

describe('scheduled backup completion and retention', () => {
  const storageReady = async () => {
    await seedServer();
    await lifecycle.installServer(SERVER_ID);
    await writeFile(path.join(lifecycle.serverDataDir(SERVER_ID), 'save.dat'), 'A real save');
    return seedSchedule({ action: 'backup', onlyWhenOnline: false });
  };
  const runStatus = (id: string) => prisma.schedule.findUniqueOrThrow({ where: { id } });
  const archive = () =>
    prisma.backup.findFirstOrThrow({
      where: { serverId: SERVER_ID },
      orderBy: { createdAt: 'desc' },
    });

  afterEach(async () => {
    vi.restoreAllMocks();
    await backups.drainBackupJobs();
    await backups.recoverInterruptedBackups({ warn: vi.fn() });
    await rm(serverBackupDir(SERVER_ID), { recursive: true, force: true });
  });

  it('keeps a pending archive busy and publishes its actual failure without leaking diagnostics', async () => {
    const schedule = await storageReady();
    const gate = new Deferred<void>();
    const entered = new Deferred<void>();
    vi.spyOn(storage, 'createServerArchive').mockImplementationOnce(async () => {
      entered.resolve(undefined);
      await gate.promise;
      throw new Error('private storage details');
    });
    await scheduler.runScheduleNow(schedule.id, OWNER_ID);
    let before;
    try {
      await withTimeout(entered.promise, 5000, 'The backup worker did not start.');
      before = await runStatus(schedule.id);
    } finally {
      gate.resolve(undefined);
    }
    await waitFor(async () => (await archive()).status === 'failed');
    await waitForLastRun(schedule.id);
    const row = await archive();
    expect(before.lastRunStatus).toBe('running-backup:' + row.id);
    expect(row.createdById).toBe(OWNER_ID);
    expect(await runStatus(schedule.id)).toMatchObject({
      lastRunStatus: 'failed',
      lastRunError: row.error,
    });
    expect(row.error).not.toContain('private storage details');
    await waitFor(
      async () =>
        (await prisma.auditLog.count({
          where: { targetId: schedule.id, action: 'schedule.executed' },
        })) === 1,
    );
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { targetId: schedule.id, action: 'schedule.executed' },
    });
    expect(JSON.parse(audit.metadata)).toMatchObject({ status: 'failed', backupId: row.id });
  });

  it('tolerates a failed actor lookup and retries only the result of a manual run', async () => {
    const schedule = await storageReady();
    vi.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(
      new Error('Actor lookup unavailable'),
    );
    const update = prisma.schedule.updateMany.bind(prisma.schedule);
    let writes = 0;
    vi.spyOn(scheduleQueries, 'updateMany').mockImplementation(async (args) => {
      if (args.data.lastRunStatus === 'success' && ++writes < 3) throw new Error('Busy');
      return update(args);
    });
    await scheduler.runScheduleNow(schedule.id, OWNER_ID);
    await scheduler.drainScheduleRuns();
    expect(writes).toBe(3);
    expect((await runStatus(schedule.id)).lastRunStatus).toBe('success');
    expect(await prisma.backup.count()).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { targetId: schedule.id, action: 'schedule.executed', actorId: OWNER_ID },
      }),
    ).toBe(1);
  });

  it('never lets an automatic retry overwrite a newer result after an ambiguous commit', async () => {
    const schedule = await storageReady();
    await scheduler.startScheduler({ intervalMs: 30 });
    const update = prisma.schedule.updateMany.bind(prisma.schedule);
    let writes = 0;
    vi.spyOn(scheduleQueries, 'updateMany').mockImplementation(async (args) => {
      const result = await update(args);
      if (args.data.lastRunStatus === 'success' && ++writes === 1) {
        await prisma.schedule.update({
          where: { id: schedule.id },
          data: { lastRunStatus: 'failed', lastRunError: 'Later result' },
        });
        throw new Error('Lost acknowledgement');
      }
      return result;
    });
    await prisma.schedule.update({ where: { id: schedule.id }, data: { nextRunAt: new Date() } });
    await waitFor(async () => writes === 2, 5000);
    await scheduler.drainScheduleRuns();
    expect(await runStatus(schedule.id)).toMatchObject({
      lastRunStatus: 'failed',
      lastRunError: 'Later result',
    });
    expect(await prisma.backup.count()).toBe(1);
  });

  it('recovers the exact committed archive after a lost result write without replaying it', async () => {
    const schedule = await storageReady();
    const update = prisma.schedule.updateMany.bind(prisma.schedule);
    const failure = vi.spyOn(scheduleQueries, 'updateMany').mockImplementation(async (args) => {
      if (args.data.lastRunStatus === 'success') throw new Error('Interrupted result write');
      return update(args);
    });
    await scheduler.runScheduleNow(schedule.id);
    await scheduler.drainScheduleRuns();
    expect(
      failure.mock.calls.filter(([args]) => args.data.lastRunStatus === 'success'),
    ).toHaveLength(3);
    failure.mockRestore();
    const saved = await archive();
    expect(saved.status).toBe('completed');
    expect((await runStatus(schedule.id)).lastRunStatus).toBe('running-backup:' + saved.id);
    // Reopen SQLite without any process-local run state. No audit records
    // or inferred time windows are needed to identify the finished backup.
    scheduler.resetSchedulerState();
    await prisma.auditLog.deleteMany();
    await prisma.$disconnect();
    await backups.recoverInterruptedBackups({ warn: vi.fn() });
    await scheduler.startScheduler();
    expect(await runStatus(schedule.id)).toMatchObject({
      lastRunStatus: 'success',
      lastRunError: null,
    });
    expect(await prisma.backup.count()).toBe(1);
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('distinguishes interrupted from failed runs, including disabled schedules, without replay', async () => {
    await seedServer({ status: 'offline' });
    const source = await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } });
    await prisma.server.create({ data: { ...source, id: 'srv_foreign' } });
    const cases = ['running', 'manual', 'missing', 'unchecked', 'corrupt', 'foreign', 'command'];
    const past = new Date(Date.now() - 60_000);
    for (const kind of cases) {
      const row = await seedSchedule({
        id: 'sch_' + kind,
        action: kind === 'command' ? 'command' : 'backup',
        enabled: kind !== 'manual',
        nextRunAt: past,
      });
      await prisma.schedule.update({
        where: { id: row.id },
        data: {
          lastRunAt: past,
          lastRunStatus: kind === 'command' ? 'running:abc' : 'running-backup:bak_' + kind,
        },
      });
      if (kind !== 'missing' && kind !== 'command')
        await prisma.backup.create({
          data: {
            id: 'bak_' + kind,
            serverId: kind === 'foreign' ? 'srv_foreign' : SERVER_ID,
            name: 'Nightly',
            automatic: kind !== 'manual',
            status: kind === 'running' ? 'running' : 'completed',
            checksum: kind === 'unchecked' ? null : kind === 'corrupt' ? 'invalid' : 'a'.repeat(64),
          },
        });
    }
    const check = vi.spyOn(lifecycle, 'sendCommand');
    await backups.recoverInterruptedBackups({ warn: vi.fn() });
    const reads = vi.spyOn(prisma.backup, 'findMany');
    const visible = await scheduler.visibleRuns(await prisma.schedule.findMany());
    expect(reads).toHaveBeenCalledOnce();
    expect(visible.filter((row) => row.lastRunStatus === 'failed').map((row) => row.id)).toEqual([
      'sch_running',
    ]);
    expect(visible.filter((row) => row.lastRunStatus === 'unknown')).toHaveLength(cases.length - 1);
    expect(
      await prisma.schedule.count({ where: { lastRunStatus: { startsWith: 'running' } } }),
    ).toBe(cases.length);
    await scheduler.startScheduler();
    for (const kind of cases) {
      const row = await runStatus('sch_' + kind);
      expect(row).toMatchObject({
        lastRunAt: past,
        lastRunStatus: kind === 'running' ? 'failed' : 'unknown',
      });
      expect(row.lastRunError).toMatch(
        kind === 'running' ? /check backups/i : /outcome is unknown/i,
      );
      if (row.enabled) expect(row.nextRunAt?.getTime()).toBeGreaterThan(Date.now());
    }
    expect(check).not.toHaveBeenCalled();
    expect(await prisma.backup.count()).toBe(5);
    expect((await backups.getBackup('bak_running')).status).toBe('failed');
  });

  it('keeps a future automatic occurrence distinct from the interrupted one', async () => {
    await seedServer({ status: 'running' });
    const next = new Date(Date.now() + 60_000);
    const row = await seedSchedule({ nextRunAt: next });
    const past = new Date(Date.now() - 60_000);
    const command = vi.spyOn(lifecycle, 'sendCommand').mockResolvedValue(undefined);
    await prisma.schedule.update({
      where: { id: row.id },
      data: { lastRunAt: past, lastRunStatus: 'running:old' },
    });
    await scheduler.startScheduler({ intervalMs: 40 });
    expect(await runStatus(row.id)).toMatchObject({
      lastRunAt: past,
      lastRunStatus: 'unknown',
      nextRunAt: next,
    });
    await expect(scheduler.runScheduleNow(row.id)).rejects.toMatchObject({ code: 'conflict' });
    expect(command).not.toHaveBeenCalled();
    await prisma.schedule.update({ where: { id: row.id }, data: { nextRunAt: new Date() } });
    await waitFor(async () => (await runStatus(row.id)).lastRunStatus === 'success');
    await scheduler.drainScheduleRuns();
    expect(command).toHaveBeenCalledOnce();
    expect((await runStatus(row.id)).nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('discards a stale recovery result if another outcome already replaced the marker', async () => {
    await seedServer({ status: 'offline' });
    const row = await seedSchedule({ enabled: false });
    await prisma.schedule.update({
      where: { id: row.id },
      data: { lastRunAt: new Date(), lastRunStatus: 'running:abc' },
    });
    const update = prisma.schedule.updateMany.bind(prisma.schedule);
    vi.spyOn(scheduleQueries, 'updateMany').mockImplementationOnce(async (args) => {
      await prisma.schedule.update({ where: { id: row.id }, data: { lastRunStatus: 'success' } });
      return update(args);
    });
    await scheduler.startScheduler();
    expect((await runStatus(row.id)).lastRunStatus).toBe('success');
  });

  it('rolls back the backup row when an action edit revoked its pending claim', async () => {
    const row = await storageReady();
    await prisma.schedule.update({
      where: { id: row.id },
      data: { action: 'command', payload: 'say hi' },
    });
    await expect(
      backups.createScheduledBackup(SERVER_ID, null, false, { id: row.id, marker: 'running:gone' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await prisma.backup.count()).toBe(0);
  });

  it('allows independent command timers and trims only failed attempts after an archive failure', async () => {
    const schedule = await storageReady();
    await lifecycle.startServer(SERVER_ID);
    await prisma.backup.createMany({
      data: Array.from({ length: 11 }, (_, index) => ({
        id: 'bak_prior' + index,
        serverId: SERVER_ID,
        name: 'Prior',
        automatic: true,
        status: index === 0 ? 'completed' : 'failed',
        createdAt: new Date(1_700_000_000_000 + index),
      })),
    });
    const command = await seedSchedule({ action: 'command', payload: 'say Saving' });
    const gate = new Deferred<void>();
    const entered = new Deferred<void>();
    vi.spyOn(storage, 'createServerArchive').mockImplementationOnce(async () => {
      entered.resolve(undefined);
      await gate.promise;
      throw new PlatterError('insufficient_resources', 'Archive full.');
    });
    try {
      await scheduler.runScheduleNow(schedule.id);
      await withTimeout(entered.promise, 5000, 'The archive did not start.');
      await scheduler.runScheduleNow(command.id);
      await waitForLastRun(command.id);
      expect((await runStatus(command.id)).lastRunStatus).toBe('success');
    } finally {
      gate.resolve(undefined);
      await scheduler.drainScheduleRuns();
    }
    expect((await runStatus(schedule.id)).lastRunStatus).toBe('failed');
    expect(await prisma.backup.count({ where: { serverId: SERVER_ID, status: 'failed' } })).toBe(
      10,
    );
    expect(await prisma.backup.findUnique({ where: { id: 'bak_prior0' } })).toMatchObject({
      status: 'completed',
    });
  });

  it('never lets failed attempts rotate out recoverable snapshots', async () => {
    const schedule = await storageReady();
    const old = Array.from({ length: 22 }, (_, index) => ({
      id: 'bak_old' + index,
      serverId: SERVER_ID,
      name: 'Historical',
      status: index < 10 || index >= 20 ? 'completed' : 'failed',
      automatic: index !== 20,
      locked: index === 21,
      createdAt: new Date(1_700_000_000_000 + index),
    }));
    await prisma.backup.createMany({ data: old });
    await mkdir(serverBackupDir(SERVER_ID), { recursive: true });
    for (const row of old)
      if (row.status === 'completed')
        await writeFile(path.join(serverBackupDir(SERVER_ID), row.id + '.tar.gz'), 'archive');
    await scheduler.runScheduleNow(schedule.id);
    await scheduler.drainScheduleRuns();
    await backups.drainBackupJobs();
    expect((await runStatus(schedule.id)).lastRunStatus).toBe('success');
    expect((await archive()).status).toBe('completed');
    const remaining = await prisma.backup.findMany({
      where: { serverId: SERVER_ID, status: 'completed' },
    });
    expect(remaining).toHaveLength(12);
    expect(remaining.map((row) => row.id)).toEqual(
      expect.arrayContaining(['bak_old1', 'bak_old20', 'bak_old21']),
    );
    expect(await readFile(path.join(serverBackupDir(SERVER_ID), 'bak_old1.tar.gz'), 'utf8')).toBe(
      'archive',
    );
  });

  it('recovers a full automatic failure history and preserves locked and manual snapshots', async () => {
    const schedule = await storageReady();
    await prisma.backup.createMany({
      data: Array.from({ length: 50 }, (_, index) => ({
        id: 'bak_event' + index,
        serverId: SERVER_ID,
        name: 'Old',
        automatic: index !== 0,
        locked: index === 1,
        status: 'failed',
        createdAt: new Date(1_700_000_000_000 + index),
      })),
    });
    await scheduler.runScheduleNow(schedule.id);
    await scheduler.drainScheduleRuns();
    await backups.drainBackupJobs();
    expect((await runStatus(schedule.id)).lastRunStatus).toBe('success');
    expect(
      await prisma.backup.count({
        where: { serverId: SERVER_ID, automatic: true, locked: false, status: 'failed' },
      }),
    ).toBeLessThanOrEqual(10);
    expect(await prisma.backup.count({ where: { id: { in: ['bak_event0', 'bak_event1'] } } })).toBe(
      2,
    );
    expect((await archive()).status).toBe('completed');
  });

  it('advances an enabled schedule with no future time on startup without replaying it', async () => {
    await seedServer();
    const row = await seedSchedule({
      timezone: 'America/New_York',
      cron: '0 4 * * *',
      nextRunAt: null,
    });
    const now = new Date();
    await scheduler.startScheduler();
    const current = await runStatus(row.id);
    expect(current.lastRunAt).toBeNull();
    expect(current.nextRunAt?.getTime()).toBeGreaterThan(now.getTime());
  });
});

describe('scheduler ownership and drain', () => {
  const read = (id: string) => prisma.schedule.findUniqueOrThrow({ where: { id } });
  afterEach(async () => {
    scheduler.stopScheduler();
    await scheduler.drainScheduleRuns();
    vi.restoreAllMocks();
  });
  it('does not dispatch a stale action when an edit keeps the same due time', async () => {
    await seedServer();
    await lifecycle.installServer(SERVER_ID);
    await scheduler.startScheduler({ intervalMs: 40 });
    const update = prisma.schedule.updateMany.bind(prisma.schedule);
    vi.spyOn(scheduleQueries, 'updateMany').mockImplementationOnce(async (args) => {
      await prisma.schedule.update({
        where: { id: 'sch_changed' },
        data: { action: 'command', payload: 'say hi', onlyWhenOnline: true },
      });
      return update(args);
    });
    const row = await seedSchedule({
      id: 'sch_changed',
      action: 'start',
      nextRunAt: new Date(Date.now() - 500),
    });
    await waitForLastRun(row.id);
    expect((await read(row.id)).lastRunStatus).toBe('skipped');
    expect((await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } })).status).toBe(
      'offline',
    );
  });

  it('skips a colliding automatic restart, then drains the original restart before disconnect', async () => {
    await seedServer();
    await lifecycle.installServer(SERVER_ID);
    await lifecycle.startServer(SERVER_ID);
    await scheduler.startScheduler({ intervalMs: 40 });
    const manual = await seedSchedule({ action: 'restart' });
    const driver = await getDriver(NODE_ID);
    const start = driver.start.bind(driver);
    const gate = new Deferred<void>();
    const entered = new Deferred<void>();
    let starts = 0;
    driver.start = async (id) => {
      starts++;
      entered.resolve(undefined);
      await gate.promise;
      return start(id);
    };
    try {
      await scheduler.runScheduleNow(manual.id, OWNER_ID);
      await withTimeout(entered.promise, 5000, 'Restart did not reach the driver.');
      const sibling = await seedSchedule({
        action: 'restart',
        onlyWhenOnline: false,
        nextRunAt: new Date(Date.now() - 500),
      });
      await waitForLastRun(sibling.id);
      expect(await read(sibling.id)).toMatchObject({
        lastRunStatus: 'skipped',
        lastRunError: expect.stringContaining('already running'),
      });
      expect((await read(sibling.id)).nextRunAt?.getTime()).toBeGreaterThan(Date.now());
      scheduler.stopScheduler();
      await expect(scheduler.runScheduleNow(sibling.id)).rejects.toMatchObject({
        code: 'conflict',
      });
      const drain = scheduler.drainScheduleRuns();
      gate.resolve(undefined);
      await drain;
      expect((await read(manual.id)).lastRunStatus).toBe('success');
      expect(starts).toBe(1);
      expect(
        await prisma.auditLog.count({
          where: { action: 'schedule.executed', targetId: manual.id, actorId: OWNER_ID },
        }),
      ).toBe(1);
    } finally {
      gate.resolve(undefined);
      driver.start = start;
    }
  });

  it('records a missing server as a failed action', async () => {
    await seedServer({ status: 'offline' });
    const row = await seedSchedule({ action: 'backup', onlyWhenOnline: false });
    vi.spyOn(prisma.server, 'findUnique').mockResolvedValueOnce(null);
    await scheduler.runScheduleNow(row.id);
    await scheduler.drainScheduleRuns();
    expect(await read(row.id)).toMatchObject({
      lastRunStatus: 'failed',
      lastRunError: 'The server no longer exists.',
    });
    expect(await prisma.backup.count()).toBe(0);
  });
});
