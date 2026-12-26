import { mkdir, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nodeCapacitySchema, serverStatsSchema } from '@platter/shared';
import { afterAll, expect, it, vi } from 'vitest';
import { prisma } from '../../db.js';
import * as asyncUtils from '../../lib/async.js';
import { serverDataDir } from '../../lib/paths.js';
import { closeTestHarness, ensureTestNode } from '../../test/helpers.js';
import { resetDrivers } from '../../orchestration/registry.js';
import { liveDiskUsage } from '../disk-usage.js';
import { collectDiskOnce } from '../metrics.js';
import { getNodeCapacity } from '../nodes.js';
import { getServerStats } from '../servers.js';
import { closeTimeseriesDb, flushSamples, querySeries } from '../timeseries.js';

afterAll(async () => {
  closeTimeseriesDb();
  resetDrivers();
  await closeTestHarness();
});

it('distinguishes missing, empty and populated offline worlds without a container', async () => {
  const nodeId = await ensureTestNode();
  const owner = await prisma.user.create({
    data: {
      id: 'usr_disk',
      email: 'disk@example.test',
      username: 'disk',
      displayName: 'Disk',
      passwordHash: 'x',
    },
  });
  const seed = (id: string) =>
    prisma.server.create({
      data: {
        id,
        name: id,
        ownerId: owner.id,
        nodeId,
        blueprintKey: 'minecraft-java',
        status: 'offline',
        memoryMb: 512,
        diskMb: 1024,
        cpuCores: 1,
      },
    });
  const world = await seed('srv_world');
  const empty = await seed('srv_empty');
  const missing = await seed('srv_missing');
  await mkdir(serverDataDir(world.id), { recursive: true });
  await mkdir(serverDataDir(empty.id), { recursive: true });
  const file = path.join(serverDataDir(world.id), 'level.dat');
  const size = 3 * 1024 * 1024;
  await writeFile(file, 'world');
  await truncate(file, size);

  for (const [server, diskBytes, diskUsageAvailable] of [
    [world, size, true],
    [empty, 0, true],
    [missing, 0, false],
  ] as const) {
    expect(serverStatsSchema.parse(await getServerStats(server))).toMatchObject({
      diskBytes,
      diskUsageAvailable,
      status: 'offline',
    });
  }
  expect(nodeCapacitySchema.parse(await getNodeCapacity(nodeId))).toMatchObject({
    diskUsedMb: 3,
    diskUsageAvailable: false,
  });

  await collectDiskOnce();
  await flushSamples();
  const points = (id: string) =>
    querySeries(id, 'disk', new Date(Date.now() - 60_000), new Date(Date.now() + 60_000), 'raw');
  expect(await points(missing.id)).toEqual([]);
  expect(await points(empty.id)).toMatchObject([{ avg: 0 }]);
  expect(await points(world.id)).toMatchObject([{ avg: size }]);

  await mkdir(serverDataDir(missing.id));
  expect(await getNodeCapacity(nodeId)).toMatchObject({ diskUsedMb: 3, diskUsageAvailable: true });
});

it('adds parallel readings once and keeps fleet reads bounded', async () => {
  let pending = 0;
  let peak = 0;
  const servers = Array.from({ length: 20 }, (_, i) => ({ id: String(i) }));
  const driver = {
    async diskUsage(id: string) {
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      return Number(id);
    },
  };
  expect(await liveDiskUsage(driver, servers)).toEqual({ bytes: 190, available: true });
  expect(peak).toBe(4);
  expect(await liveDiskUsage(driver, [])).toEqual({ bytes: 0, available: true });
});

it('returns an unavailable snapshot on timeout and stops starting queued reads', async () => {
  const servers = Array.from({ length: 10 }, (_, i) => ({ id: String(i) }));
  const gate = new asyncUtils.Deferred<number>();
  const diskUsage = vi.fn((_id: string, _signal?: AbortSignal) => gate.promise);
  const timeout = vi.spyOn(asyncUtils, 'withTimeout').mockRejectedValueOnce(new Error('timeout'));
  try {
    const result = await liveDiskUsage({ diskUsage }, servers);
    expect(result).toEqual({ bytes: 0, available: false });
    gate.resolve(10);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(diskUsage).toHaveBeenCalledTimes(4);
    expect(diskUsage.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true);
    expect(result).toEqual({ bytes: 0, available: false });
  } finally {
    timeout.mockRestore();
  }
});
