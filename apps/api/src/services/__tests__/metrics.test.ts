import { setImmediate as settle } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeAllQueries, tryQueryBasic } from '../../minecraft/query.js';
import type * as Rcon from '../../minecraft/rcon.js';
import { getLogHub, resetLogHubs } from '../../orchestration/log-buffer.js';
import { startMetricsCollection, stopMetricsCollection } from '../metrics.js';

// Keep the real Query admission queue, context loader and parsers. All
// network and process boundaries are synthetic, including interactive reads.
const io = vi.hoisted(() => ({
  list: vi.fn(),
  load: vi.fn(),
  usage: vi.fn(),
  diskUsage: vi.fn(),
  record: vi.fn(),
  query: vi.fn(),
  command: vi.fn(),
  properties: vi.fn(),
}));
vi.mock('../../db.js', () => ({ prisma: { server: { findMany: io.list, findUnique: io.load } } }));
vi.mock('../../orchestration/registry.js', () => ({ getDriverForNode: () => io }));
vi.mock('../timeseries.js', () => ({ recordSample: io.record }));
vi.mock('../../minecraft/query-worker.js', () => ({
  runQuery: io.query,
  closeQueryWorkers: async () => {},
}));
vi.mock('../../lib/native.js', () => ({ runNative: io.properties }));
vi.mock('../../minecraft/rcon.js', async (original) => ({
  ...(await original<typeof Rcon>()),
  rconCommand: io.command,
}));

const host = '192.0.2.1';
const usage = {
  sampledAt: new Date(),
  cpuPercent: 12,
  memoryBytes: 256,
  networkRxBytes: 7,
  networkTxBytes: 9,
};
const count = (onlinePlayers: number) => ({
  kind: 'basic',
  stat: { onlinePlayers, maxPlayers: 20 },
});
const readings = (metric: string) =>
  io.record.mock.calls.filter(([, key]) => key === metric).map(([id, , value]) => [id, value]);
const start = () =>
  startMetricsCollection({ intervalMs: 1000, diskIntervalMs: 1000, gameIntervalMs: 1000 });
const tick = async () => {
  await vi.advanceTimersByTimeAsync(1000);
  await settle();
};
const gates: (() => void)[] = [];
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  gates.push(release);
  return { wait, release };
}
function fleet(size: number, rcon = false) {
  const servers = Array.from({ length: size }, (_, i) => ({
    id: 'srv_' + i,
    name: 'Fixture',
    node: { driver: 'mock', publicHost: host, endpoint: 'mock://local' },
    nodeId: 'node_test',
    createdAt: new Date(1),
    containerId: 'instance_' + i,
    status: 'running',
    suspended: false,
    blueprintKey: 'minecraft-java',
    variables: JSON.stringify({ TYPE: 'PAPER', ENABLE_RCON: String(rcon) }),
    allocations: [
      {
        portName: rcon ? 'rcon' : 'query',
        hostIp: host,
        hostPort: 26000 + i,
        protocol: rcon ? 'tcp' : 'udp',
      },
    ],
  }));
  io.list.mockImplementation(async ({ where }) =>
    servers
      .filter(
        (row) =>
          (!where.blueprintKey || row.blueprintKey === where.blueprintKey) &&
          (where.status.in ? where.status.in.includes(row.status) : row.status === where.status) &&
          (where.suspended === undefined || where.suspended === row.suspended),
      )
      .map((row) => ({ ...row })),
  );
  io.load.mockImplementation(async ({ where: { id } }) => servers.find((s) => s.id === id));
  return servers;
}
beforeEach(() => {
  vi.stubEnv('PLATTER_CONTAINER_NETWORK', '');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  io.usage.mockResolvedValue(usage);
  io.diskUsage.mockResolvedValue(256);
  io.query.mockResolvedValue(count(0));
  io.properties.mockResolvedValue({
    properties: { status: 'ready', text: 'rcon.password=synthetic' },
  });
  io.command.mockImplementation(async (_endpoint, command) =>
    command === 'list'
      ? 'There are 0 of a max of 20 players online:'
      : 'TPS from last 1m, 5m, 15m: 19.1, 19.2, 19.3',
  );
});
afterEach(async () => {
  stopMetricsCollection();
  for (const release of gates.splice(0)) release();
  await settle();
  await closeAllQueries();
  resetLogHubs();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it.each([50, 250])(
  'leaves interactive capacity and samples every one of %i running games',
  async (size) => {
    fleet(size);
    const hold = gate();
    io.usage.mockImplementation(async () => {
      await hold.wait;
      return usage;
    });
    io.diskUsage.mockImplementation(async () => {
      await hold.wait;
      return 1;
    });
    io.query.mockImplementation(async ({ port }) => {
      if (port !== 25565) await hold.wait;
      return count(0);
    });
    start();
    await settle();
    const burst = [
      io.usage.mock.calls.length,
      io.diskUsage.mock.calls.length,
      io.query.mock.calls.length,
    ];
    const interactive = tryQueryBasic({ host, port: 25565 });
    await settle();
    const admitted = io.query.mock.calls.some(([request]) => request.port === 25565);
    hold.release();
    await settle();
    const counts = readings('players');
    expect({
      burst,
      admitted,
      complete: counts.length,
      contexts: io.load.mock.calls.length,
    }).toEqual({ burst: [32, 4, 4], admitted: true, complete: size, contexts: 0 });
    expect((await interactive).ok).toBe(true);
    expect(new Set(counts.map(([id]) => id)).size).toBe(size);
    expect(counts.every(([, n]) => n === 0)).toBe(true);
    for (const metric of ['disk', 'cpu', 'memory', 'networkRx', 'networkTx'])
      expect(readings(metric)).toHaveLength(size);
  },
);

it('reads one context and one generated credential per poll and skips unused MSPT', async () => {
  fleet(12, true);
  const hold = gate();
  io.properties.mockImplementation(async () => {
    await hold.wait;
    return { properties: { status: 'ready', text: 'rcon.password=synthetic' } };
  });
  start();
  await settle();
  const projected = io.properties.mock.calls.length;
  hold.release();
  await settle();
  expect({
    projected,
    contexts: io.load.mock.calls.length,
    files: io.properties.mock.calls.length,
    commands: io.command.mock.calls.length,
  }).toEqual({ projected: 2, contexts: 0, files: 12, commands: 24 });
  expect(readings('players')).toHaveLength(12);
  expect(readings('tps')).toHaveLength(12);
  expect(readings('tps')[0]?.[1]).toBe(19.1);
  expect(io.query).not.toHaveBeenCalled();
});

it('does not let one stalled target stall later ticks or submit a duplicate read', async () => {
  fleet(10);
  const hold = gate();
  io.usage.mockImplementation(async (id) => {
    if (id === 'srv_0') await hold.wait;
    return usage;
  });
  io.diskUsage.mockImplementation(async (id) => {
    if (id === 'srv_0') await hold.wait;
    return 3;
  });
  io.query.mockImplementation(async ({ port }) => {
    if (port === 26000) await hold.wait;
    return count(3);
  });
  start();
  await settle();
  await tick();
  await tick();
  for (const metric of ['players', 'cpu', 'disk']) expect(readings(metric)).toHaveLength(27);
  hold.release();
  await settle();
  for (const metric of ['players', 'cpu', 'disk'])
    expect(readings(metric).filter(([id]) => id === 'srv_0')).toHaveLength(1);
});

it('stops accepting old results and queued work before the final flush', async () => {
  fleet(50);
  const hold = gate();
  io.usage.mockImplementation(async () => {
    await hold.wait;
    return usage;
  });
  io.diskUsage.mockImplementation(async () => {
    await hold.wait;
    return 1;
  });
  io.query.mockImplementation(async () => {
    await hold.wait;
    return count(3);
  });
  start();
  await settle();
  const probes = [...io.usage.mock.calls, ...io.diskUsage.mock.calls].map(([, signal]) => signal);
  expect(probes).toHaveLength(36);
  expect(probes.every((signal) => signal && !signal.aborted)).toBe(true);
  stopMetricsCollection();
  expect(probes.every((signal) => signal.aborted)).toBe(true);
  hold.release();
  await settle();
  await tick();
  expect({ disk: io.diskUsage.mock.calls.length, records: io.record.mock.calls.length }).toEqual({
    disk: 4,
    records: 0,
  });
});

it('discards stale results across immediate stop and restart with the same server ID', async () => {
  fleet(1);
  const hold = gate();
  io.usage.mockImplementationOnce(async () => {
    await hold.wait;
    return { ...usage, cpuPercent: 100 };
  });
  io.diskUsage.mockImplementationOnce(async () => {
    await hold.wait;
    return 999;
  });
  io.query.mockImplementationOnce(async () => {
    await hold.wait;
    return count(9);
  });
  start();
  await settle();
  stopMetricsCollection();
  start();
  await settle();
  hold.release();
  await settle();
  expect(readings('players')).toEqual([['srv_0', 0]]);
  expect(readings('cpu')).toEqual([['srv_0', 12]]);
  expect(readings('disk')).toEqual([['srv_0', 256]]);
});

it('keeps completed history but ignores a game reply spanning stop and restart', async () => {
  fleet(1);
  start();
  await settle();
  const hold = gate();
  io.query.mockImplementationOnce(async () => {
    await hold.wait;
    return count(9);
  });
  await tick();
  getLogHub('srv_0').emitStatus('stopping');
  getLogHub('srv_0').emitStatus('running');
  hold.release();
  await settle();
  await tick();
  expect(readings('players')).toEqual([
    ['srv_0', 0],
    ['srv_0', 0],
  ]);
});

it('coalesces missed ticks without starving or repeating the back of the queue', async () => {
  const servers = fleet(12);
  const first = gate();
  const second = gate();
  io.query.mockImplementation(async ({ port }) => {
    if (port < 26004) await first.wait;
    else if (port < 26008) await second.wait;
    return count(0);
  });
  start();
  await settle();
  for (let i = 0; i < 10; i++) await tick();
  expect(io.query).toHaveBeenCalledTimes(4);
  first.release();
  await settle();
  expect(io.query).toHaveBeenCalledTimes(8);
  await tick();
  getLogHub('srv_10').emitStatus('stopping');
  second.release();
  await settle();
  expect(io.query.mock.calls.map(([request]) => request.port)).toEqual([
    26000, 26001, 26002, 26003, 26004, 26005, 26006, 26007, 26008, 26009, 26011, 26000, 26001,
    26002, 26003,
  ]);
  for (const { id } of servers) expect(getLogHub(id).subscriberCount).toBe(0);
});

it('replaces an in-flight identity when a different server reuses its ID', async () => {
  const rows = fleet(1);
  const hold = gate();
  io.usage.mockImplementationOnce(async () => {
    await hold.wait;
    return { ...usage, cpuPercent: 100 };
  });
  io.diskUsage.mockImplementationOnce(async () => {
    await hold.wait;
    return 999;
  });
  io.query.mockImplementationOnce(async () => {
    await hold.wait;
    return count(7);
  });
  start();
  await settle();
  Object.assign(rows[0]!, { createdAt: new Date(2), containerId: 'replacement' });
  await tick();
  hold.release();
  await settle();
  expect(readings('players')).toEqual([['srv_0', 0]]);
  expect(readings('disk')).toEqual([['srv_0', 256]]);
  expect(readings('cpu')).toEqual([['srv_0', 12]]);
});

it('coalesces stop/start while a previous listing is pending, ignoring the old snapshot', async () => {
  const servers = fleet(5);
  const hold = gate();
  io.list.mockImplementationOnce(async () => {
    const snapshot = servers.slice();
    await hold.wait;
    return snapshot;
  });
  start();
  await settle();
  for (let i = 0; i < 4; i++) {
    stopMetricsCollection();
    start();
    await settle();
  }
  expect(io.usage).not.toHaveBeenCalled();
  servers.pop();
  hold.release();
  await settle();
  expect(io.usage).toHaveBeenCalledTimes(4);
  expect(readings('cpu')).toHaveLength(4);
});

it('rechecks an aged endpoint before use and ignores a replaced container', async () => {
  const rows = fleet(6);
  const hold = gate();
  let time = 0;
  const now = vi.spyOn(performance, 'now').mockImplementation(() => time);
  try {
    io.query.mockImplementation(async () => {
      await hold.wait;
      return count(4);
    });
    start();
    await settle();
    time = 12_000;
    Object.assign(rows[4]!, { containerId: 'replacement' });
    hold.release();
    await settle();
    expect(io.load).toHaveBeenCalledTimes(2);
    expect(io.query).toHaveBeenCalledTimes(5);
    expect(readings('players')).not.toContainEqual(['srv_4', 4]);
  } finally {
    now.mockRestore();
  }
});

it('retains independent TPS and count readings, leaves failed samples absent and excludes ineligible games', async () => {
  const servers = fleet(5, true);
  servers[2]!.blueprintKey = 'minecraft-bedrock';
  servers[3]!.suspended = true;
  servers[4]!.status = 'offline';
  io.command.mockImplementation(async (_endpoint, command, { key }) => {
    if (key === 'srv_0' && command === 'list') throw new Error('no count');
    if (key === 'srv_1' && command === 'tps') throw new Error('no TPS');
    return command === 'list'
      ? 'There are 3 of a max of 20 players online: A, B, C'
      : 'TPS from last 1m, 5m, 15m: 19.1, 19.2, 19.3';
  });
  io.diskUsage.mockRejectedValueOnce(new Error('unavailable'));
  start();
  await settle();
  expect(readings('tps')).toEqual([['srv_0', 19.1]]);
  expect(readings('players')).toEqual([['srv_1', 3]]);
  expect(io.command).toHaveBeenCalledTimes(4);
  expect(readings('disk')).toHaveLength(4);
  expect(readings('disk')).toContainEqual(['srv_4', 256]);
});

it('does not initiate commands or retain listeners after stop during a password read', async () => {
  const servers = fleet(10, true);
  const hold = gate();
  io.properties.mockImplementation(async () => {
    await hold.wait;
    return { properties: { status: 'ready', text: 'rcon.password=synthetic' } };
  });
  start();
  await settle();
  stopMetricsCollection();
  for (const { id } of servers) expect(getLogHub(id).subscriberCount).toBe(0);
  hold.release();
  await settle();
  expect(io.properties).toHaveBeenCalledTimes(2);
  expect(io.command).not.toHaveBeenCalled();
});

it('never records missing container counters as zero and still samples disk and game metrics', async () => {
  fleet(1);
  io.usage.mockResolvedValue(null);
  start();
  await settle();
  expect(io.usage).toHaveBeenCalledTimes(1);
  for (const metric of ['cpu', 'memory', 'networkRx', 'networkTx'])
    expect(readings(metric)).toEqual([]);
  expect(readings('disk')).toEqual([['srv_0', 256]]);
  expect(readings('players')).toEqual([['srv_0', 0]]);
});

it('retains memory and network samples without writing missing CPU as an idle interval', async () => {
  fleet(1);
  start();
  await settle();
  io.usage.mockResolvedValueOnce({ ...usage, cpuPercent: null, memoryBytes: 900 });
  await tick();
  expect(readings('cpu')).toEqual([['srv_0', 12]]);
  expect(readings('memory')).toEqual([
    ['srv_0', 256],
    ['srv_0', 900],
  ]);
  expect(readings('networkRx')).toHaveLength(2);
  io.usage.mockResolvedValueOnce({ ...usage, cpuPercent: 0 });
  await tick();
  expect(readings('cpu')).toEqual([
    ['srv_0', 12],
    ['srv_0', 0],
  ]);
});
