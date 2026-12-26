import { createSocket } from 'node:dgram';
import { createServer as listenTcp } from 'node:net';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createServerRequestSchema } from '@platter/shared';
import { prisma } from '../../db.js';
import { getLogHub, resetLogHubs } from '../../orchestration/log-buffer.js';
import { isMockDriver } from '../../orchestration/mock.js';
import { getDriver, resetDrivers } from '../../orchestration/registry.js';
import { changeServerPort, listServerAllocations } from '../network.js';
import {
  installServer,
  reinstallServer,
  restartServer,
  resetLifecycleState,
  reconcile,
  superviseOnce,
  killServer,
  stopServer,
  startServer,
  withServerLock,
} from '../lifecycle.js';
import { createServer } from '../servers.js';
import { getBlueprint } from '../blueprints.js';
import * as allocations from '../allocations.js';

const app = Fastify({ logger: false });
const owner = { id: 'usr_sat', role: 'owner' } as const;
const node = {
  id: 'nod_sat',
  name: 'Satisfactory',
  driver: 'mock',
  endpoint: 'tcp://mock.invalid:2375',
  publicHost: '127.0.0.1',
  portRangeStart: 24000,
  portRangeEnd: 24020,
  memoryTotalMb: 65536,
  diskTotalMb: 512000,
  cpuCores: 8,
};
const request = createServerRequestSchema.parse({
  name: 'Test factory',
  blueprintKey: 'satisfactory',
  startOnCreate: false,
  autoStart: false,
  limits: { memoryMb: 8192, diskMb: 25600 },
});
const create = (ports: Record<string, number> = {}) =>
  createServer({ ...request, ports }, owner, app.log);
const failure = { code: 'no_allocation_available' };

function bindings(game: number, messaging: number) {
  return [
    {
      name: 'game',
      protocol: 'udp',
      primary: true,
      hostIp: '0.0.0.0',
      hostPort: game,
      containerPort: game,
    },
    {
      name: 'api',
      protocol: 'tcp',
      primary: false,
      hostIp: '0.0.0.0',
      hostPort: game,
      containerPort: game,
    },
    {
      name: 'messaging',
      protocol: 'tcp',
      primary: false,
      hostIp: '0.0.0.0',
      hostPort: messaging,
      containerPort: messaging,
    },
  ];
}

beforeAll(async () => {
  await prisma.user.create({
    data: {
      id: owner.id,
      email: 'sat@example.com',
      username: 'owner',
      displayName: 'Owner',
      passwordHash: 'x',
    },
  });
});
beforeEach(async () => {
  await prisma.allocation.deleteMany();
  await prisma.server.deleteMany();
  await prisma.node.deleteMany();
  await prisma.node.create({ data: node });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLifecycleState();
  resetLogHubs();
  resetDrivers();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

it.each([
  [{}, 24000, 24001],
  [{ game: 25011 }, 25011, 24000],
  [{ api: 25012 }, 25012, 24000],
  [{ api: 24555, game: 24555, messaging: 7777 }, 24555, 7777],
  [{ messaging: 24000 }, 24001, 24000],
] as const)(
  'pairs the game transports and advertises the correct messaging endpoint for %j',
  async (ports, game, messaging) => {
    const server = await create(ports);
    expect(server.allocations).toEqual(expect.arrayContaining(bindings(game, messaging)));
    expect(await listServerAllocations(server.id)).toEqual(server.allocations);
    const driver = await getDriver(node.id);
    vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
    const recreate = vi.spyOn(driver, 'recreate');
    await installServer(server.id);
    const spec = recreate.mock.calls[0]![0];
    expect(spec.env).toMatchObject({
      SERVERGAMEPORT: String(game),
      SERVERMESSAGINGPORT: String(messaging),
    });
    expect(spec.ports).toEqual(
      expect.arrayContaining(
        bindings(game, messaging).map(({ hostIp, hostPort, containerPort, protocol }) => ({
          hostIp,
          hostPort,
          containerPort,
          protocol,
        })),
      ),
    );
  },
);

it('refuses inconsistent explicit ports without leaving claims behind', async () => {
  await expect(create({ game: 24555, api: 24556 })).rejects.toMatchObject(failure);
  await expect(create({ api: 24555, messaging: 24555 })).rejects.toMatchObject(failure);
  expect(await prisma.server.count()).toBe(0);
  expect(await prisma.allocation.count()).toBe(0);
});

it('keeps concurrent servers separate and never pairs an unrelated admin port', async () => {
  const created = await Promise.all([create(), create(), create()]);
  const numbers = created.flatMap(({ allocations: rows }) => {
    expect(rows).toHaveLength(3);
    const game = rows.find((row) => row.name === 'game')!.hostPort;
    const messaging = rows.find((row) => row.name === 'messaging')!.hostPort;
    expect(rows).toEqual(expect.arrayContaining(bindings(game, messaging)));
    return [game, messaging];
  });
  expect(new Set(numbers).size).toBe(6);
  const cs2 = getBlueprint('counter-strike-2');
  const rows = await allocations.allocatePorts(node.id, {}, cs2.ports, cs2.key);
  expect(new Set(rows.map((row) => row.hostPort)).size).toBe(rows.length);
  await allocations.releaseReservations(rows);
});

it.each(['tcp', 'udp'] as const)(
  'skips a live local %s listener and leaves both ports intact on a rejected move',
  async (protocol) => {
    const tcp = listenTcp();
    const udp = createSocket('udp4');
    const used = await new Promise<number>((resolve, reject) => {
      if (protocol === 'tcp') {
        tcp.once('error', reject);
        tcp.listen(0, '127.0.0.1', () => {
          const address = tcp.address();
          if (!address || typeof address === 'string') throw new Error('missing TCP port');
          resolve(address.port);
        });
      } else {
        udp.once('error', reject);
        udp.bind(0, '127.0.0.1', () => resolve(udp.address().port));
      }
    });
    try {
      await prisma.node.update({
        where: { id: node.id },
        data: { endpoint: '/local-mock.sock', portRangeStart: used, portRangeEnd: used },
      });
      await expect(create({ messaging: used === 29999 ? 29998 : 29999 })).rejects.toMatchObject(
        failure,
      );
      await prisma.node.update({
        where: { id: node.id },
        data: { portRangeStart: 24000, portRangeEnd: 24100 },
      });
      const server = await create();
      await expect(changeServerPort(server.id, 'game', used)).rejects.toMatchObject(failure);
      expect(await listServerAllocations(server.id)).toEqual(server.allocations);
    } finally {
      await new Promise<void>((resolve) => {
        if (protocol === 'tcp') tcp.close(() => resolve());
        else udp.close(() => resolve());
      });
    }
  },
);

it('blocks a legacy split until an explicit pairing and returns both authoritative mappings', async () => {
  const { id } = await create();
  await prisma.allocation.updateMany({
    where: { serverId: id, portName: 'api' },
    data: { hostPort: 25055 },
  });
  const driver = await getDriver(node.id);
  vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
  const recreate = vi.spyOn(driver, 'recreate');
  await prisma.server.update({
    where: { id },
    data: { status: 'offline', installedAt: new Date() },
  });
  await expect(startServer(id)).rejects.toThrow('change the API port');
  expect(recreate).not.toHaveBeenCalled();
  const change = await changeServerPort(id, 'api', 24000);
  expect(change).toEqual({
    allocation: bindings(24000, 24001)[1],
    pairedAllocation: bindings(24000, 24001)[0],
    requiresRestart: false,
  });
  await installServer(id);
  const moved = await changeServerPort(id, 'game', 25056);
  expect(moved.allocation).toEqual(bindings(25056, 24001)[0]);
  expect(moved.pairedAllocation).toEqual(bindings(25056, 24001)[1]);
  const message = await changeServerPort(id, 'messaging', 25057);
  expect(message.pairedAllocation).toBeUndefined();
  await installServer(id);
  expect(recreate.mock.calls.at(-1)?.[0].env).toMatchObject({
    SERVERGAMEPORT: '25056',
    SERVERMESSAGINGPORT: '25057',
  });
  expect(await listServerAllocations(id)).toEqual(bindings(25056, 25057));
});

it('rolls back a conflicting pair, including a recycled row, and keeps messaging separate', async () => {
  const { id, allocations: original } = await create();
  await prisma.allocation.create({
    data: {
      id: 'alc_spareudp',
      nodeId: node.id,
      hostIp: '0.0.0.0',
      hostPort: 25051,
      protocol: 'udp',
    },
  });
  await prisma.allocation.create({
    data: {
      id: 'alc_busytcp',
      nodeId: node.id,
      hostIp: '0.0.0.0',
      hostPort: 25051,
      protocol: 'tcp',
      portName: 'api',
    },
  });
  for (const [name, port] of [
    ['game', 25051],
    ['messaging', 24000],
    ['api', 24001],
  ] as const) {
    await expect(changeServerPort(id, name, port)).rejects.toMatchObject(failure);
    expect(await listServerAllocations(id)).toEqual(original);
  }
  await prisma.allocation.update({ where: { id: 'alc_busytcp' }, data: { portName: null } });
  await changeServerPort(id, 'game', 25051);
  expect(await listServerAllocations(id)).toEqual(expect.arrayContaining(bindings(25051, 24001)));
});

it('refuses stale or running edits and never swaps a live port', async () => {
  const server = await create();
  await withServerLock(server.id, async () => {
    await expect(changeServerPort(server.id, 'api', 25012)).rejects.toMatchObject({
      code: 'invalid_state',
    });
  });
  const driver = await getDriver(node.id);
  vi.spyOn(driver, 'inspect').mockResolvedValue({
    ...(await driver.inspect(server.id)),
    running: true,
    state: 'running',
  });
  await expect(changeServerPort(server.id, 'messaging', 25013)).rejects.toThrow(
    'stopped before changing its ports',
  );
  expect(await listServerAllocations(server.id)).toEqual(server.allocations);
});

it('rejects a cross-protocol race at final claim and rolls back the entire provisional pair', async () => {
  const other = await create();
  const reserve = allocations.allocatePorts;
  vi.spyOn(allocations, 'allocatePorts').mockImplementationOnce(async (...args) => {
    const provisional = await reserve(...args);
    // Another provision already owns the number through the other protocol.
    await prisma.allocation.create({
      data: {
        id: 'alc_winner',
        nodeId: node.id,
        serverId: other.id,
        hostIp: '0.0.0.0',
        hostPort: 25123,
        protocol: 'udp',
        portName: 'other',
      },
    });
    return provisional;
  });
  await expect(create({ messaging: 25123 })).rejects.toMatchObject({ ...failure, retryable: true });
  expect(await prisma.server.count()).toBe(1);
  expect(
    await prisma.allocation.count({ where: { serverId: null, portName: { not: null } } }),
  ).toBe(0);
  expect(await prisma.allocation.findUniqueOrThrow({ where: { id: 'alc_winner' } })).toMatchObject({
    serverId: other.id,
    hostPort: 25123,
  });
  await create({ messaging: 25124 });
});

it('keeps a live pre-upgrade server reachable when restart or reinstall needs intervention', async () => {
  const { id } = await create();
  const driver = await getDriver(node.id);
  vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
  await installServer(id);
  await driver.start(id);
  await prisma.server.update({ where: { id }, data: { status: 'running' } });
  const stop = vi.spyOn(driver, 'stop');
  const recreate = vi.spyOn(driver, 'recreate');
  const original = await driver.inspect(id);
  await prisma.allocation.updateMany({
    where: { serverId: id, portName: 'api' },
    data: { hostPort: 24599 },
  });
  await expect(restartServer(id)).rejects.toThrow('change the API port');
  await expect(reinstallServer(id)).rejects.toThrow('change the API port');
  await expect(changeServerPort(id, 'api', 24000)).rejects.toThrow('Stop the server');
  vi.spyOn(driver, 'assertDataMount').mockRejectedValue(new Error('nested Docker mount'));
  await expect(restartServer(id)).rejects.toThrow('nested Docker mount');
  expect(stop).not.toHaveBeenCalled();
  expect(recreate).not.toHaveBeenCalled();
  expect(await driver.inspect(id)).toMatchObject({ id: original.id, running: true });
  expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toMatchObject({
    status: 'running',
  });
});

it('refuses a free row moved and released between the scan and the claim', async () => {
  const id = 'alc_detached';
  await prisma.allocation.create({
    data: { id, nodeId: node.id, hostPort: 25044, protocol: 'udp' },
  });
  const list = prisma.allocation.findMany.bind(prisma.allocation);
  vi.spyOn(prisma.allocation, 'findMany').mockImplementationOnce(async (args) => {
    const rows = await list(args);
    // Another operator has claimed, renumbered and released the same row.
    await prisma.allocation.update({ where: { id }, data: { hostPort: 25045 } });
    return rows;
  });
  await expect(create({ game: 25044 })).rejects.toMatchObject(failure);
  expect(await prisma.server.count()).toBe(0);
  expect(await prisma.allocation.findUniqueOrThrow({ where: { id } })).toMatchObject({
    hostPort: 25045,
    portName: null,
    serverId: null,
  });
});

it('honours a pending reservation across protocols until release', async () => {
  const server = await create();
  const port = {
    name: 'other',
    label: 'Other',
    protocol: 'udp' as const,
    primary: true,
    bindLocal: true,
    containerPort: 7777,
  };
  const rows = await allocations.allocatePorts(node.id, { other: 25066 }, [port]);
  try {
    await expect(changeServerPort(server.id, 'messaging', 25066)).rejects.toMatchObject(failure);
    expect(await listServerAllocations(server.id)).toEqual(server.allocations);
  } finally {
    await allocations.releaseReservations(rows);
  }
  await expect(changeServerPort(server.id, 'messaging', 25066)).resolves.toMatchObject({
    allocation: { hostPort: 25066 },
  });
});

it('rolls back a delayed paired edit after another writer changes its peer binding', async () => {
  const { id } = await create();
  const driver = await getDriver(node.id);
  const state = await driver.inspect(id);
  vi.spyOn(driver, 'inspect').mockImplementationOnce(async () => {
    await prisma.allocation.updateMany({
      where: { serverId: id, portName: 'api' },
      data: { hostIp: '127.0.0.1' },
    });
    return state;
  });
  await expect(changeServerPort(id, 'game', 25077)).rejects.toMatchObject(failure);
  const rows = await listServerAllocations(id);
  expect(rows.find((row) => row.name === 'game')).toMatchObject({
    hostPort: 24000,
    hostIp: '0.0.0.0',
  });
  expect(rows.find((row) => row.name === 'api')).toMatchObject({
    hostPort: 24000,
    hostIp: '127.0.0.1',
  });
});

it('preserves a pending loopback allocation for the same TCP port', async () => {
  const { id } = await create();
  await prisma.allocation.create({
    data: {
      id: 'alc_pending',
      nodeId: node.id,
      hostIp: '127.0.0.1',
      hostPort: 25088,
      protocol: 'tcp',
      portName: 'rcon',
    },
  });
  await expect(changeServerPort(id, 'messaging', 25088)).rejects.toMatchObject(failure);
  expect(await listServerAllocations(id)).toEqual(bindings(24000, 24001));
});

async function factory() {
  const { id } = await create();
  const driver = await getDriver(node.id);
  if (!isMockDriver(driver)) throw new Error('mock required');
  vi.spyOn(driver, 'pullImage').mockResolvedValue(undefined);
  await installServer(id);
  const status = async () => (await prisma.server.findUniqueOrThrow({ where: { id } })).status;
  return { id, driver, status };
}

it('waits beyond five minutes and listener logs, then trusts a current game health check once', async () => {
  const { id, driver, status } = await factory();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    await startServer(id);
    const hub = getLogHub(id);
    hub.append({ stream: 'stdout', content: 'Server API listening on port 24000' });
    await withServerLock(id, async () => {});
    expect(await status()).toBe('starting');
    const state = await driver.inspect(id);
    expect(state.satisfactoryHealth).toBe('pending');
    const inspect = vi.spyOn(driver, 'inspect').mockResolvedValue(state);
    vi.advanceTimersByTime(300000);
    await superviseOnce();
    expect(await status()).toBe('starting');
    expect(
      hub.backlog().filter((l) => l.content.includes('Still waiting for the Satisfactory API')),
    ).toHaveLength(1);
    inspect.mockResolvedValue({ ...state, id: 'different', satisfactoryHealth: 'ready' });
    await superviseOnce();
    expect(await status()).toBe('starting');
    inspect.mockRestore();
    driver.advance(5000);
    await superviseOnce();
    await superviseOnce();
    expect(await status()).toBe('running');
    expect(hub.backlog().filter((l) => l.content.includes(' is ready.'))).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['starting', 'running'] as const)(
  'rechecks a previous %s game on panel upgrade before declaring readiness',
  async (previous) => {
    const { id, driver, status } = await factory();
    await startServer(id);
    const state = await driver.inspect(id);
    resetLifecycleState();
    resetLogHubs();
    await prisma.server.update({ where: { id }, data: { status: previous } });
    const inspect = vi
      .spyOn(driver, 'inspect')
      .mockResolvedValue({ ...state, satisfactoryHealth: 'pending' });
    await reconcile();
    await superviseOnce();
    expect(await status()).toBe('starting');
    inspect.mockResolvedValue({ ...state, satisfactoryHealth: 'ready' });
    await superviseOnce();
    expect(await status()).toBe('running');
    resetLifecycleState();
    resetLogHubs();
    await reconcile();
    expect(await status()).toBe('running');
  },
);

it.each(['stop', 'kill'])(
  'explains a missing health check once and still allows %s',
  async (action) => {
    const { id, driver, status } = await factory();
    await startServer(id);
    const state = await driver.inspect(id);
    const inspect = vi
      .spyOn(driver, 'inspect')
      .mockResolvedValue({ ...state, satisfactoryHealth: 'unavailable' });
    await superviseOnce();
    await superviseOnce();
    expect(await status()).toBe('starting');
    expect(
      getLogHub(id)
        .backlog()
        .filter((l) => l.content.includes('API health check is unavailable')),
    ).toHaveLength(1);
    inspect.mockRestore();
    if (action === 'stop') await stopServer(id);
    else await killServer(id);
    driver.advance(6000);
    await superviseOnce();
    expect(await status()).toBe('offline');
  },
);

it('keeps a pending stop ahead of Satisfactory health across a panel restart', async () => {
  const { id, driver, status } = await factory();
  await startServer(id);
  vi.spyOn(driver, 'stop').mockResolvedValueOnce(undefined);
  const kill = vi.spyOn(driver, 'kill');
  await expect(stopServer(id)).rejects.toMatchObject({ code: 'driver_error', retryable: false });
  resetLifecycleState();
  resetLogHubs();
  const state = await driver.inspect(id);
  const inspect = vi.spyOn(driver, 'inspect').mockResolvedValue({
    ...state,
    satisfactoryHealth: 'pending',
  });
  await reconcile();
  expect(await status()).toBe('stopping');
  inspect.mockResolvedValue({ ...state, satisfactoryHealth: 'ready' });
  await superviseOnce();
  expect(await status()).toBe('stopping');
  expect(kill).not.toHaveBeenCalled();
  inspect.mockRestore();
  await killServer(id);
  expect(await status()).toBe('offline');
});
