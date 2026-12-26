import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createServerRequestSchema, updateNodeRequestSchema } from '@platter/shared';
import { prisma } from '../../db.js';
import { Deferred } from '../../lib/async.js';
import { getDriver, pollHealthOnce, resetDrivers } from '../../orchestration/registry.js';
import { testNode as probeNode, updateNode } from '../nodes.js';
import * as allocations from '../allocations.js';
import { createServer, updateServer } from '../servers.js';

const app = Fastify({ logger: false });
const owner = { id: 'usr_capacity', role: 'owner' } as const;
const node = {
  id: 'nod_node1',
  name: 'First',
  driver: 'mock',
  endpoint: 'tcp://first.invalid:2375',
  publicHost: '127.0.0.1',
  portRangeStart: 25000,
  portRangeEnd: 25010,
  memoryTotalMb: 2048,
  diskTotalMb: 8192,
  cpuCores: 2,
};
const request = createServerRequestSchema.parse({
  name: 'Test server',
  blueprintKey: 'terraria',
  startOnCreate: false,
  limits: { memoryMb: 1024, diskMb: 2048 },
});
const create = (game: number) => createServer({ ...request, ports: { game } }, owner, app.log);
const read = (id: string) => prisma.server.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  await prisma.user.create({
    data: {
      id: owner.id,
      email: 'owner@example.com',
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
  resetDrivers();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

it('selects a fitting node even when another has more RAM and too little disk', async () => {
  const full = {
    ...node,
    id: 'nod_node2',
    name: 'Full',
    endpoint: 'tcp://full.invalid:2375',
    memoryTotalMb: 16384,
    diskTotalMb: 1024,
  };
  await prisma.node.create({ data: full });
  const server = await create(25000);
  expect((await read(server.id)).nodeId).toBe(node.id);
  await expect(createServer({ ...request, nodeId: full.id }, owner, app.log)).rejects.toMatchObject(
    { code: 'insufficient_resources' },
  );
});

it.each([
  { memoryTotalMb: 1024, diskTotalMb: 4096, overcommitRatio: 1 },
  { memoryTotalMb: 1024, diskTotalMb: 3072, overcommitRatio: 2 },
])(
  'rechecks $memoryTotalMb MiB RAM and $diskTotalMb MiB disk after concurrent placement and releases the lost port',
  async (data) => {
    await prisma.node.update({ where: { id: node.id }, data });
    // Both callers pass placement and reserve distinct ports before either
    // starts the transaction. No dependence on SQLite scheduling or a timer.
    const allocate = allocations.allocatePorts;
    const gate = new Deferred<void>();
    let ready = 0;
    vi.spyOn(allocations, 'allocatePorts').mockImplementation(async (...args) => {
      const reserved = await allocate(...args);
      if (++ready === 2) gate.resolve(undefined);
      await gate.promise;
      return reserved;
    });
    const outcomes = await Promise.allSettled([create(25000), create(25001)]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'insufficient_resources', retryable: true },
    });
    expect(await prisma.server.count()).toBe(1);
    const free = await prisma.allocation.findFirstOrThrow({ where: { serverId: null } });
    expect(free.portName).toBeNull();
    await prisma.node.update({
      where: { id: node.id },
      data: { memoryTotalMb: 1024, diskTotalMb: 4096, overcommitRatio: 2 },
    });
    await create(free.hostPort);
    expect(await prisma.server.count()).toBe(2);
  },
);

it.each(['memoryMb', 'diskMb'] as const)(
  'serializes %s increases on separate servers',
  async (key) => {
    await prisma.node.update({
      where: { id: node.id },
      data: { memoryTotalMb: 3072, diskTotalMb: 6144 },
    });
    const a = await read((await create(25000)).id);
    const b = await read((await create(25001)).id);
    const changes = { limits: { [key]: a[key] * 2 } };
    const results = await Promise.allSettled(
      [a, b].map((s) => updateServer(s, changes, [], app.log)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'insufficient_resources' },
    });
    expect((await read(a.id))[key] + (await read(b.id))[key]).toBe(a[key] * 3);
  },
);

it('checks capacity without a blueprint and still permits labels and reductions above capacity', async () => {
  const { id } = await create(25000);
  const server = await prisma.server.update({
    where: { id },
    data: { blueprintKey: 'removed-template' },
  });
  await prisma.node.update({
    where: { id: node.id },
    data: { memoryTotalMb: 512, diskTotalMb: 1024 },
  });
  await expect(
    updateServer(server, { limits: { diskMb: 3072 } }, [], app.log),
  ).rejects.toMatchObject({ code: 'insufficient_resources' });
  await updateServer(server, { name: 'Renamed', autoRestart: false }, [], app.log);
  await updateServer(await read(id), { limits: { memoryMb: 768 } }, [], app.log);
  expect(await read(id)).toMatchObject({
    name: 'Renamed',
    autoRestart: false,
    memoryMb: 768,
    diskMb: 2048,
  });
});

it('reserves an existing detached port for a single caller before publishing its label', async () => {
  await prisma.allocation.create({
    data: { id: 'alc_existing', nodeId: node.id, hostPort: 25000 },
  });
  const intents = ['game', 'query', 'console'];
  const results = await Promise.allSettled(
    intents.map((name) =>
      allocations.allocatePorts(node.id, { [name]: 25000 }, [
        { name, label: name, containerPort: 7777, protocol: 'tcp', primary: true },
      ]),
    ),
  );
  const winners = results.flatMap((result, index) =>
    result.status === 'fulfilled' ? [intents[index]] : [],
  );
  expect(winners).toHaveLength(1);
  expect(
    (await prisma.allocation.findUniqueOrThrow({ where: { id: 'alc_existing' } })).portName,
  ).toBe(winners[0]);
});

it.each([
  { name: 'game', reduceCapacity: false },
  { name: 'console', reduceCapacity: false },
  { name: 'console', reduceCapacity: true },
])(
  'does not claim or release a recycled $name reservation after expiry (lost capacity = $reduceCapacity)',
  async ({ name, reduceCapacity }) => {
    const allocate = allocations.allocatePorts;
    const ports = [
      {
        name,
        label: name,
        containerPort: 7777,
        protocol: 'tcp' as const,
        primary: true,
        bindLocal: name === 'console',
      },
    ];
    const next = () => allocate(node.id, { [name]: 25000 }, ports);
    vi.spyOn(allocations, 'allocatePorts').mockImplementationOnce(async (...args) => {
      const stale = await allocate(...args);
      // Only advance Date while the second caller prunes and recycles
      // the first lease. No timers or database timeouts are mocked.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        const fresh = await next();
        expect(fresh[0]?.id).toBe(stale[0]?.id);
      } finally {
        clock.mockRestore();
      }
      if (reduceCapacity)
        await prisma.node.update({ where: { id: node.id }, data: { memoryTotalMb: 512 } });
      return stale;
    });
    await expect(create(25000)).rejects.toMatchObject({
      code: reduceCapacity ? 'insufficient_resources' : 'no_allocation_available',
      retryable: true,
    });
    expect(await prisma.server.count()).toBe(0);
    expect(await prisma.allocation.findFirstOrThrow()).toMatchObject({
      serverId: null,
      portName: name,
      primary: true,
    });
    await expect(next()).rejects.toMatchObject({ code: 'no_allocation_available' });
  },
);

it('rolls back a partial claim without clearing a replacement binding', async () => {
  const allocate = allocations.allocatePorts;
  vi.spyOn(allocations, 'allocatePorts').mockImplementationOnce(
    async (nodeId, requested, ports) => {
      const rows = await allocate(nodeId, { ...requested, query: 25001 }, [
        ...ports,
        { name: 'query', label: 'Query', containerPort: 7778, protocol: 'tcp', primary: false },
      ]);
      // Simulate a binding changed in SQLite outside this process.
      await prisma.allocation.updateMany({
        where: { nodeId, hostPort: 25001 },
        data: { hostIp: '127.0.0.1', primary: true },
      });
      return rows;
    },
  );
  await expect(create(25000)).rejects.toMatchObject({
    code: 'no_allocation_available',
    retryable: true,
  });
  expect(await prisma.server.count()).toBe(0);
  const rows = await prisma.allocation.findMany({ orderBy: { hostPort: 'asc' } });
  expect(rows[0]).toMatchObject({ serverId: null, portName: null, primary: false });
  expect(rows[1]).toMatchObject({
    serverId: null,
    portName: 'query',
    primary: true,
    hostIp: '127.0.0.1',
  });
  await create(25000);
});

it('keeps endpoint changes off assigned nodes without blocking ordinary admin saves', async () => {
  const { id } = await create(25000);
  const before = await prisma.allocation.findMany({ where: { serverId: id } });
  const driver = await getDriver(node.id);
  for (const status of ['offline', 'running', 'provisioning']) {
    await prisma.server.update({ where: { id }, data: { status } });
    for (const change of [{ endpoint: 'tcp://next.invalid:2375' }, { driver: 'docker' }]) {
      const input = updateNodeRequestSchema.parse({ ...change, name: 'Should roll back' });
      await expect(updateNode(node.id, input)).rejects.toMatchObject({ code: 'conflict' });
      expect(await prisma.node.findUniqueOrThrow({ where: { id: node.id } })).toMatchObject(node);
    }
  }
  const patch = updateNodeRequestSchema.parse({ publicHost: 'updated.invalid' });
  expect(patch).toEqual({ publicHost: 'updated.invalid' });
  await updateNode(node.id, patch);
  const saved = await updateNode(
    node.id,
    updateNodeRequestSchema.parse({
      driver: node.driver,
      endpoint: node.endpoint,
      description: 'new',
      memoryTotalMb: 512,
      portRangeStart: 25001,
    }),
  );
  expect(saved).toMatchObject({
    driver: node.driver,
    endpoint: node.endpoint,
    publicHost: 'updated.invalid',
    memoryTotalMb: 512,
    description: 'new',
    serverCount: 1,
    portRangeStart: 25001,
    memoryAllocatedMb: 1024,
  });
  expect(await getDriver(node.id)).toBe(driver);
  expect(await prisma.allocation.findMany({ where: { serverId: id } })).toEqual(before);
});

it.each(['poll', 'manual'])(
  'ignores a stale %s result after switching an empty node',
  async (mode) => {
    const driver = await getDriver(node.id);
    const old = await driver.health();
    await prisma.node.update({
      where: { id: node.id },
      data: { status: 'online', lastSeenAt: new Date(), driverVersion: 'old' },
    });
    const endpoint = 'tcp://other.invalid:2375';
    vi.spyOn(driver, 'health').mockImplementationOnce(async () => {
      await updateNode(node.id, { endpoint });
      return old;
    });
    if (mode === 'poll') await pollHealthOnce();
    else await expect(probeNode(node.id)).rejects.toMatchObject({ code: 'conflict' });
    expect(await prisma.node.findUniqueOrThrow({ where: { id: node.id } })).toMatchObject({
      endpoint,
      status: 'unknown',
      driverVersion: null,
      lastSeenAt: null,
    });
    expect(await getDriver(node.id)).not.toBe(driver);
  },
);

it.each([
  { endpoint: 'tcp://changed.invalid:2375' },
  { driver: 'docker' as const },
  { portRangeStart: 25001 },
])('abandons a stale placement when the node changes after probing (%j)', async (changes) => {
  const allocate = allocations.allocatePorts;
  vi.spyOn(allocations, 'allocatePorts').mockImplementationOnce(async (...args) => {
    const reserved = await allocate(...args);
    await updateNode(node.id, changes);
    return reserved;
  });
  await expect(createServer(request, owner, app.log)).rejects.toMatchObject({
    code: 'conflict',
    retryable: true,
  });
  expect(await prisma.server.count()).toBe(0);
  expect(await prisma.allocation.findFirstOrThrow()).toMatchObject({
    serverId: null,
    portName: null,
    primary: false,
  });
  const retry = await createServer(request, owner, app.log);
  expect(retry.allocations[0]?.hostPort).toBe('portRangeStart' in changes ? 25001 : 25000);
});

it('serializes concurrent range edits and still honors an explicit port outside the auto range', async () => {
  const outcomes = await Promise.allSettled([
    updateNode(node.id, { portRangeStart: 25006 }),
    updateNode(node.id, { portRangeEnd: 25005 }),
  ]);
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { code: 'bad_request' },
  });
  const after = await prisma.node.findUniqueOrThrow({ where: { id: node.id } });
  expect(after.portRangeEnd).toBeGreaterThanOrEqual(after.portRangeStart);
  expect((await create(25110)).allocations[0]?.hostPort).toBe(25110);
});
