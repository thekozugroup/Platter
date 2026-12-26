import { setImmediate as settle } from 'node:timers/promises';
import type { Server } from '@prisma/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nodeCapacitySchema, serverStatsSchema } from '@platter/shared';
import { Deferred } from '../../lib/async.js';
import { getNodeCapacity } from '../nodes.js';
import { getServerStats } from '../servers.js';

const io = vi.hoisted(() => ({
  node: vi.fn(),
  servers: vi.fn(),
  usage: vi.fn(),
  diskUsage: vi.fn(),
  health: vi.fn(),
  players: vi.fn(),
}));
vi.mock('../../db.js', () => ({
  prisma: {
    node: { findUnique: io.node },
    server: {
      findMany: io.servers,
      aggregate: async () => ({ _count: { _all: 1 }, _sum: { memoryMb: 256, diskMb: 1024 } }),
    },
    $queryRaw: async () => [{ used: 1n }],
    allocation: { findMany: async () => [{ serverId: 'srv_0' }] },
  },
}));
vi.mock('../../orchestration/registry.js', () => ({
  getDriver: async () => io,
  getDriverForNode: () => io,
}));
vi.mock('../players.js', () => ({ getPlayerCount: io.players }));

const MIB = 1024 * 1024;
const nodeId = 'nod_live';
const sample = {
  sampledAt: new Date(),
  cpuPercent: 12,
  memoryBytes: MIB,
  memoryLimitBytes: 256 * MIB,
  networkRxBytes: 123,
  networkTxBytes: 456,
};
function fleet(count: number) {
  const rows = Array.from(
    { length: count },
    (_, i) =>
      ({
        id: 'srv_' + i,
        nodeId,
        createdAt: new Date(0),
        suspended: false,
        status: 'running',
        startedAt: new Date(1),
        memoryMb: 256,
        containerId: 'container' + i,
        blueprintKey: 'minecraft-java',
      }) as Server,
  );
  io.servers.mockImplementation(async ({ where }) =>
    where.status === 'running' ? rows.filter((r) => r.status === 'running') : rows,
  );
  return rows;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  io.node.mockImplementation(async ({ where }) => ({
    id: where.id,
    status: 'online',
    memoryTotalMb: 2048,
    diskTotalMb: 4096,
    cpuCores: 4,
    portRangeStart: 1000,
    portRangeEnd: 1009,
  }));
  io.health.mockResolvedValue({ reachable: true, containersRunning: 8 });
  io.usage.mockResolvedValue(sample);
  io.diskUsage.mockResolvedValue(MIB);
  io.players.mockResolvedValue({ online: 5, max: 25 });
});
afterEach(async () => {
  await settle();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it.each([50, 250])(
  'bounds capacity work and shares one live pass across three readers of %i games',
  async (size) => {
    fleet(size);
    const gate = new Deferred<void>();
    io.usage.mockImplementation(async () => {
      await gate.promise;
      return sample;
    });
    io.diskUsage.mockImplementation(async () => {
      await gate.promise;
      return MIB;
    });
    const batch = Promise.all([
      getNodeCapacity(nodeId),
      getNodeCapacity(nodeId),
      getNodeCapacity(nodeId),
    ]);
    await settle();
    const peaks = [
      io.usage.mock.calls.length,
      io.diskUsage.mock.calls.length,
      io.health.mock.calls.length,
    ];
    gate.resolve();
    const results = await batch;
    expect({
      peaks,
      usage: io.usage.mock.calls.length,
      disk: io.diskUsage.mock.calls.length,
    }).toEqual({ peaks: [32, 4, 1], usage: size, disk: size });
    for (const result of results)
      expect(nodeCapacitySchema.parse(result)).toMatchObject({
        memoryUsedMb: size,
        diskUsedMb: size,
        cpuPercent: 3 * size,
        usageAvailable: true,
        diskUsageAvailable: true,
        containersRunning: 8,
        containersRunningAvailable: true,
      });
  },
);

it('distinguishes a missing sample from an actual zero for stopped games, live games and the host', async () => {
  const rows = fleet(3);
  rows[2]!.status = 'offline';
  io.usage.mockResolvedValueOnce(null);
  io.health.mockResolvedValueOnce({ reachable: false, containersRunning: null });
  expect(await getNodeCapacity(nodeId)).toMatchObject({
    memoryUsedMb: 1,
    cpuPercent: null,
    diskUsedMb: 3,
    usageAvailable: false,
    diskUsageAvailable: true,
    containersRunningAvailable: false,
  });
  expect(io.usage).toHaveBeenCalledTimes(2);
  rows.forEach((r) => {
    r.status = 'offline';
  });
  io.health.mockResolvedValueOnce({ reachable: true, containersRunning: 0 });
  expect(await getNodeCapacity(nodeId)).toMatchObject({
    memoryUsedMb: 0,
    cpuPercent: 0,
    usageAvailable: true,
    diskUsedMb: 3,
    containersRunning: 0,
    containersRunningAvailable: true,
  });
  io.usage.mockResolvedValueOnce(null);
  expect(await getServerStats(rows[0]!)).toMatchObject({
    usageAvailable: false,
    diskUsageAvailable: true,
    playersOnline: null,
  });
  io.usage.mockResolvedValueOnce({ ...sample, cpuPercent: 0, memoryBytes: 0 });
  rows[0]!.status = 'running';
  expect(await getServerStats(rows[0]!)).toMatchObject({
    usageAvailable: true,
    cpuPercent: 0,
    memoryBytes: 0,
  });
});

it('preserves disk and player readings when one usage call fails', async () => {
  const row = fleet(1)[0]!;
  io.usage.mockRejectedValueOnce(new Error('transport'));
  const result = serverStatsSchema.parse(await getServerStats(row));
  expect(result).toMatchObject({
    usageAvailable: false,
    diskUsageAvailable: true,
    memoryLimitBytes: 256 * MIB,
    playersOnline: 5,
    diskBytes: MIB,
  });
});

it('bounds the live window, releases a stuck console poll and ignores its late result', async () => {
  const row = fleet(1)[0]!;
  const pending = new Deferred<typeof sample>();
  io.usage.mockReturnValueOnce(pending.promise);
  const result = getServerStats(row);
  await settle();
  await vi.advanceTimersByTimeAsync(4000);
  const fast = await Promise.race([result, settle().then(() => null)]);
  pending.resolve(sample);
  await result;
  expect(fast).toMatchObject({
    usageAvailable: false,
    diskUsageAvailable: true,
    diskBytes: MIB,
    playersOnline: 5,
  });
  expect(io.usage.mock.calls[0]?.[1]?.aborted).toBe(true);
  expect(await getServerStats(row)).toMatchObject({ usageAvailable: true, memoryBytes: MIB });
});

it('keeps completed node readings after the deadline and aborts stalled requests', async () => {
  fleet(40);
  const hold = new Deferred<typeof sample>();
  const health = new Deferred<{ reachable: boolean; containersRunning: number }>();
  io.usage.mockReturnValueOnce(hold.promise);
  io.health.mockReturnValueOnce(health.promise);
  const result = getNodeCapacity(nodeId);
  await settle();
  await vi.advanceTimersByTimeAsync(10_000);
  const fast = await Promise.race([result, settle().then(() => null)]);
  hold.resolve(sample);
  health.resolve({ reachable: true, containersRunning: 40 });
  await result;
  expect(fast).toMatchObject({
    memoryUsedMb: 39,
    cpuPercent: null,
    diskUsedMb: 40,
    usageAvailable: false,
    diskUsageAvailable: true,
    containersRunningAvailable: false,
  });
  expect(io.usage.mock.calls[0]?.[1]?.aborted).toBe(true);
  expect(io.health.mock.calls[0]?.[0]?.aborted).toBe(true);
});

it('shares the current process only and cancels the driver when the last reader leaves', async () => {
  const row = fleet(1)[0]!;
  const first = new AbortController(),
    second = new AbortController();
  const pending = new Deferred<typeof sample>();
  io.usage.mockReturnValueOnce(pending.promise);
  const reads = Promise.allSettled([
    getServerStats(row, first.signal),
    getServerStats(row, second.signal),
  ]);
  await settle();
  first.abort();
  await settle();
  const aborted = io.usage.mock.calls[0]?.[1]?.aborted;
  const replacement = await getServerStats({ ...row, containerId: 'new' });
  second.abort();
  await settle();
  const finished = io.usage.mock.calls[0]?.[1]?.aborted;
  pending.resolve(sample);
  const results = await reads;
  expect({
    aborted,
    finished,
    calls: io.usage.mock.calls.length,
    players: io.players.mock.calls.length,
  }).toEqual({ aborted: false, finished: true, calls: 2, players: 2 });
  expect(results.every((r) => r.status === 'rejected')).toBe(true);
  expect(replacement.usageAvailable).toBe(true);
});
it('keeps an independent interactive lane and stops a shared capacity pass only after its last reader', async () => {
  const rows = fleet(50);
  const slow = (signal: AbortSignal) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  io.usage.mockImplementation((_id, signal) => slow(signal));
  io.diskUsage.mockImplementation((_id, signal) => slow(signal));
  io.health.mockImplementation(slow);
  const a = new AbortController(),
    b = new AbortController();
  const pending = Promise.allSettled([
    getNodeCapacity(nodeId, a.signal),
    getNodeCapacity(nodeId, b.signal),
  ]);
  await settle();
  const active = [
    ...io.usage.mock.calls.map((c) => c[1]),
    ...io.diskUsage.mock.calls.map((c) => c[1]),
    io.health.mock.calls[0]?.[0],
  ];
  expect(active).toHaveLength(37);
  a.abort();
  await settle();
  expect(active.every((signal) => !signal.aborted)).toBe(true);
  io.usage.mockResolvedValueOnce(sample);
  io.diskUsage.mockResolvedValueOnce(MIB);
  const interactive = await getServerStats(rows[49]!);
  expect(interactive).toMatchObject({
    usageAvailable: true,
    diskUsageAvailable: true,
    playersOnline: 5,
  });
  b.abort();
  const results = await pending;
  expect(results.every((r) => r.status === 'rejected')).toBe(true);
  expect(active.every((signal) => signal.aborted)).toBe(true);
  await settle();
  expect(io.usage).toHaveBeenCalledTimes(33);
  expect(io.diskUsage).toHaveBeenCalledTimes(5);
});

it('rotates slow reads past a stalled first wave instead of starving the same games every poll', async () => {
  fleet(40);
  const slow = (id: string, signal: AbortSignal) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  io.usage.mockImplementation(slow);
  io.diskUsage.mockImplementation(slow);
  for (let pass = 0; pass < 10; pass++) {
    const current = getNodeCapacity(nodeId);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await current).toMatchObject({ usageAvailable: false, diskUsageAvailable: false });
  }
  expect(new Set(io.usage.mock.calls.map((c) => c[0])).size).toBe(40);
  expect(new Set(io.diskUsage.mock.calls.map((c) => c[0])).size).toBe(40);
});

it('redacts raced container totals if the host just reported disabled cgroups', async () => {
  fleet(2);
  io.health.mockResolvedValueOnce({
    reachable: true,
    containersRunning: 2,
    resourceWarnings: ['cgroups_disabled'],
  });
  const stats = nodeCapacitySchema.parse(await getNodeCapacity(nodeId));
  expect(stats).toMatchObject({
    resourceWarnings: ['cgroups_disabled'],
    usageAvailable: false,
    memoryUsedMb: 0,
    cpuPercent: null,
    diskUsedMb: 2,
    diskUsageAvailable: true,
    containersRunning: 2,
  });
});

it('keeps complete memory totals when only CPU is unknown, independent of the full server poll', async () => {
  const [row] = fleet(2);
  io.usage.mockImplementation(async (_id, _signal, options) =>
    options?.allowPartialCpu ? { ...sample, cpuPercent: null } : sample,
  );
  const [capacity, server] = await Promise.all([getNodeCapacity(nodeId), getServerStats(row!)]);
  expect(nodeCapacitySchema.parse(capacity)).toMatchObject({
    usageAvailable: true,
    memoryUsedMb: 2,
    cpuPercent: null,
  });
  expect(serverStatsSchema.parse(server)).toMatchObject({
    usageAvailable: true,
    memoryBytes: MIB,
    cpuPercent: 12,
  });
  expect(io.usage).toHaveBeenCalledTimes(3);
  io.usage.mockResolvedValueOnce({ ...sample, cpuPercent: null });
  expect(serverStatsSchema.parse(await getServerStats(row!))).toMatchObject({
    usageAvailable: true,
    memoryBytes: MIB,
    cpuPercent: null,
  });
});

it('queues whole node scans so one refresh cannot exhaust every driver slot and erase later cards', async () => {
  const rows = fleet(32);
  const ids = Array.from({ length: 12 }, (_, i) => 'nod_batch_' + i);
  io.servers.mockImplementation(async ({ where }) =>
    rows.map((row) => ({ ...row, nodeId: where.nodeId, id: where.nodeId + '_' + row.id })),
  );
  const gate = new Deferred<void>();
  io.usage.mockImplementation(async () => {
    await gate.promise;
    return sample;
  });
  io.diskUsage.mockImplementation(async () => {
    await gate.promise;
    return MIB;
  });
  const queued = new AbortController(),
    shared = new AbortController();
  const reads = Promise.allSettled([
    ...ids.map((id, i) => getNodeCapacity(id, i === 11 ? queued.signal : undefined)),
    getNodeCapacity(ids[10]!, shared.signal),
  ]);
  await settle();
  const peaks = [io.usage.mock.calls.length, io.diskUsage.mock.calls.length];
  queued.abort();
  shared.abort();
  await settle();
  gate.resolve();
  const results = await reads;
  expect(peaks).toEqual([32, 8]);
  for (const [i, result] of results.entries()) {
    if (i >= 11) expect(result.status).toBe('rejected');
    else
      expect(result).toMatchObject({
        status: 'fulfilled',
        value: {
          nodeId: ids[i],
          usageAvailable: true,
          diskUsageAvailable: true,
          memoryUsedMb: 32,
          diskUsedMb: 32,
        },
      });
  }
  expect(io.usage).toHaveBeenCalledTimes(11 * 32);
  expect(io.diskUsage).toHaveBeenCalledTimes(11 * 32);
  for (const calls of [io.usage.mock.calls, io.diskUsage.mock.calls]) {
    expect(calls.some(([id]) => id.startsWith(ids[11] + '_'))).toBe(false);
  }
});

it('does not reserve a whole worker batch for a node with one running game', async () => {
  const rows = fleet(1);
  io.servers.mockImplementation(async ({ where }) => [{ ...rows[0], nodeId: where.nodeId }]);
  const gate = new Deferred<void>();
  io.usage.mockImplementation(async () => {
    await gate.promise;
    return sample;
  });
  io.diskUsage.mockImplementation(async () => {
    await gate.promise;
    return MIB;
  });
  const batch = Promise.all(Array.from({ length: 8 }, (_, i) => getNodeCapacity('nod_small_' + i)));
  await settle();
  const started = [io.usage.mock.calls.length, io.diskUsage.mock.calls.length];
  gate.resolve();
  await batch;
  expect(started).toEqual([8, 8]);
});
