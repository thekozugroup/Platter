import { createServer, type Server as NetServer } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatterError, type BlueprintPort } from '@platter/shared';

/**
 * Allocation is the one part of provisioning with a genuine concurrency requirement, so
 * these run against a real SQLite database rather than a stubbed client: the unique
 * constraint the allocator leans on only exists there, and a fake would test the mock.
 */

const { prisma } = await import('../../db.js');
const { allocatePorts, bindAddressFor, listAllocations, reconcileBindAddresses, releasePorts } =
  await import('../allocations.js');
const { checkServerReachability } = await import('../network.js');
const { getBlueprint } = await import('../blueprints.js');
const { panelOnlyAddress } = await import('../../net/host.js');

const NODE_ID = 'nod_test';
const OWNER_ID = 'usr_test';

const GAME: BlueprintPort = {
  name: 'game',
  label: 'Game',
  containerPort: 25565,
  protocol: 'tcp',
  primary: true,
};
const QUERY: BlueprintPort = {
  name: 'query',
  label: 'Query',
  containerPort: 25565,
  protocol: 'udp',
  primary: false,
};

async function listenOn(port: number) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    await close(server);
    throw new Error('no port assigned');
  }
  return { server, port: address.port };
}

async function freePort(): Promise<number> {
  const { server, port } = await listenOn(0);
  await close(server);
  return port;
}

async function close(server: NetServer): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

async function setRange(start: number, end: number): Promise<void> {
  await prisma.node.update({
    where: { id: NODE_ID },
    data: { portRangeStart: start, portRangeEnd: end },
  });
}

async function createServerRow(id: string): Promise<void> {
  await prisma.server.create({
    data: {
      id,
      name: id,
      blueprintKey: 'minecraft-java',
      nodeId: NODE_ID,
      ownerId: OWNER_ID,
      memoryMb: 1024,
      diskMb: 1024,
      cpuCores: 0,
    },
  });
}

beforeAll(async () => {
  await prisma.user.create({
    data: {
      id: OWNER_ID,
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
  await prisma.node.create({
    data: {
      id: NODE_ID,
      name: 'local',
      driver: 'mock',
      // A local socket path: the allocator only bind-probes nodes that share this
      // machine's network stack, and these tests depend on that probe running.
      endpoint: '/var/run/docker.sock',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25001,
      memoryTotalMb: 16384,
      diskTotalMb: 512000,
      cpuCores: 8,
    },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await prisma.allocation.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('private administration ports', () => {
  it.each(['/var/run/docker.sock', 'tcp://remote.invalid:2376', 'https://remote.invalid:2376'])(
    'keeps Palworld REST private and fixes existing allocations on %s',
    async (endpoint) => {
      const node = await prisma.node.update({
        where: { id: NODE_ID },
        data: { endpoint, portRangeEnd: 25100 },
      });
      const pal = getBlueprint('palworld');
      expect(pal.features).toMatchObject({ playerList: false, console: false });
      const ports = await allocatePorts(NODE_ID, {}, pal.ports);
      const rest = ports.find((row) => row.portName === 'restapi')!;
      expect(rest.hostIp).toBe('127.0.0.1');
      expect(ports.find((row) => row.portName === 'game')?.hostIp).toBe('0.0.0.0');
      const minecraft = getBlueprint('minecraft-java').ports.find((port) => port.name === 'rcon')!;
      expect(bindAddressFor(minecraft, node)).toBe(
        endpoint.startsWith('/') ? '127.0.0.1' : '0.0.0.0',
      );
      const legacy = await prisma.allocation.update({
        where: { id: rest.id },
        data: { hostIp: '0.0.0.0' },
      });
      await expect(reconcileBindAddresses(node, pal.ports, [legacy])).resolves.toMatchObject([
        { hostIp: '127.0.0.1' },
      ]);
      expect((await prisma.allocation.findUniqueOrThrow({ where: { id: rest.id } })).hostIp).toBe(
        '127.0.0.1',
      );
    },
  );

  it('blocks startup on an occupied private binding or stale allocation instead of publishing a wildcard', async () => {
    const node = await prisma.node.findUniqueOrThrow({ where: { id: NODE_ID } });
    const ports = getBlueprint('palworld').ports;
    await createServerRow('srv_1');
    await createServerRow('srv_2');
    const legacy = await prisma.allocation.create({
      data: {
        id: 'alc_legacy',
        nodeId: NODE_ID,
        serverId: 'srv_1',
        protocol: 'tcp',
        hostPort: 25000,
        hostIp: '0.0.0.0',
        portName: 'restapi',
      },
    });
    await prisma.allocation.create({
      data: { ...legacy, id: 'alc_private', serverId: 'srv_2', hostIp: '127.0.0.1' },
    });
    await expect(reconcileBindAddresses(node, ports, [legacy])).rejects.toMatchObject({
      code: 'invalid_state',
      message: expect.stringContaining('another port'),
    });
    await prisma.allocation.delete({ where: { id: 'alc_private' } });
    await prisma.allocation.update({ where: { id: legacy.id }, data: { serverId: 'srv_2' } });
    await expect(reconcileBindAddresses(node, ports, [legacy])).rejects.toMatchObject({
      code: 'invalid_state',
      message: expect.stringContaining('allocation changed'),
    });
    expect(await prisma.allocation.findUnique({ where: { id: legacy.id } })).toMatchObject({
      serverId: 'srv_2',
      hostIp: '0.0.0.0',
    });
  });

  it.each(['bridge', 'remote'])('never probes the panel loopback in %s mode', async (mode) => {
    if (mode === 'bridge') vi.stubEnv('PLATTER_CONTAINER_NETWORK', 'bridge');
    const node = await prisma.node.update({
      where: { id: NODE_ID },
      data: {
        endpoint: mode === 'remote' ? 'tcp://other.invalid:2376' : 'unix:///var/run/docker.sock',
      },
    });
    for (const host of [
      '127.0.0.1',
      '127.0.0.2',
      '127.1',
      'localhost',
      '::1',
      '::ffff:127.0.0.1',
      '0.0.0.0',
    ])
      expect(panelOnlyAddress(node, host), host).toBe(true);
    for (const host of ['10.0.0.1', 'node.example', '2001:db8::1'])
      expect(panelOnlyAddress(node, host), host).toBe(false);
    const listen = createServer((socket) => socket.end());
    const connection = vi.fn();
    listen.on('connection', connection);
    const port = await new Promise<number>((resolve) =>
      listen.listen(0, '127.0.0.1', () => {
        const address = listen.address();
        if (address && typeof address !== 'string') resolve(address.port);
      }),
    );
    try {
      await setRange(port, port);
      await createServerRow('srv_1');
      const [row] = await allocatePorts(NODE_ID, { game: port }, [GAME]);
      expect(row?.hostPort).toBe(port);
      await prisma.allocation.update({ where: { id: row!.id }, data: { serverId: 'srv_1' } });
      await expect(checkServerReachability('srv_1', 'game')).resolves.toMatchObject({
        host: '127.0.0.1',
        port,
        connected: false,
        listening: null,
        reachability: 'unknown',
      });
      expect(connection).not.toHaveBeenCalled();
    } finally {
      await close(listen);
    }
  });
});

describe('allocatePorts', () => {
  it('reserves one host port per blueprint port and marks the primary', async () => {
    const base = await freePort();
    await setRange(base, base + 10);

    const rows = await allocatePorts(NODE_ID, {}, [GAME, QUERY]);

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.portName)).toEqual(['game', 'query']);
    expect(rows[0]?.primary).toBe(true);
    expect(rows[1]?.primary).toBe(false);
    expect(rows[0]?.protocol).toBe('tcp');
    expect(rows[1]?.protocol).toBe('udp');
    // Distinct numbers, so the two mappings are readable in `docker ps`.
    expect(rows[0]?.hostPort).not.toBe(rows[1]?.hostPort);
    // Unowned until the caller claims them.
    expect(rows.every((row) => row.serverId === null)).toBe(true);
  });

  it('honours an explicit port', async () => {
    const port = await freePort();
    await setRange(port - 5, Math.min(port + 5, 65535));

    const rows = await allocatePorts(NODE_ID, { game: port }, [GAME]);
    expect(rows[0]?.hostPort).toBe(port);
  });

  it('skips a port that is owned by another server', async () => {
    const base = (await freePort()) - 1;
    await setRange(base, base + 1);
    await createServerRow('srv_taken');
    await prisma.allocation.create({
      data: {
        id: 'alc_taken',
        nodeId: NODE_ID,
        hostIp: '0.0.0.0',
        hostPort: base,
        protocol: 'tcp',
        serverId: 'srv_taken',
      },
    });

    const rows = await allocatePorts(NODE_ID, {}, [GAME]);
    expect(rows[0]?.hostPort).toBe(base + 1);
  });

  it('reuses a detached row instead of leaving it stranded', async () => {
    const base = await freePort();
    await setRange(base, base + 1);
    await prisma.allocation.create({
      data: {
        id: 'alc_free',
        nodeId: NODE_ID,
        hostIp: '0.0.0.0',
        hostPort: base,
        protocol: 'tcp',
        serverId: null,
        portName: 'stale',
      },
    });

    const rows = await allocatePorts(NODE_ID, {}, [GAME]);
    expect(rows[0]?.id).toBe('alc_free');
    expect(rows[0]?.portName).toBe('game');
    // No second row for the same port: the unique key would have refused it anyway.
    expect(await prisma.allocation.count()).toBe(1);
  });

  it('retries past insert conflicts when provisions race', async () => {
    const base = await freePort();
    const wanted = 6;
    await setRange(base, base + wanted * 2);

    // Every one of these scans the table before any of them writes, so they all believe
    // the same port is free. Only the unique constraint separates them.
    const results = await Promise.all(
      Array.from({ length: wanted }, async () => allocatePorts(NODE_ID, {}, [GAME])),
    );

    const ports = results.map((rows) => rows[0]?.hostPort);
    expect(new Set(ports).size).toBe(wanted);
    expect(await prisma.allocation.count()).toBe(wanted);
  });

  it('detects a port that something outside Platter is already listening on', async () => {
    // The kernel guarantees the port it chooses, never the number
    // immediately after it. Hold a second real socket until the probe.
    const first = await listenOn(0);
    const second = await listenOn(0).catch(async (error: unknown) => {
      await close(first.server);
      throw error;
    });
    const [occupied, available] = first.port < second.port ? [first, second] : [second, first];
    const base = occupied.port;
    try {
      await setRange(base, available.port);
      await close(available.server);
      const rows = await allocatePorts(NODE_ID, {}, [GAME]);
      expect(rows[0]?.hostPort).toBeGreaterThan(base);
      expect(rows[0]?.hostPort).toBeLessThanOrEqual(available.port);
      await prisma.allocation.deleteMany();

      // Asked for by name, it is a refusal that names the field.
      const rejected = await allocatePorts(NODE_ID, { game: base }, [GAME]).catch(
        (error: unknown) => error,
      );
      expect(rejected).toBeInstanceOf(PlatterError);
      expect((rejected as PlatterError).code).toBe('no_allocation_available');
      expect((rejected as PlatterError).details?.['ports.game']).toBeDefined();
    } finally {
      if (available.server.listening) await close(available.server);
      await close(occupied.server);
    }
  });

  it('throws no_allocation_available when the range is exhausted', async () => {
    const base = await freePort();
    await setRange(base, base);
    await allocatePorts(NODE_ID, {}, [GAME]);
    await prisma.allocation.updateMany({ data: { serverId: null } });

    // One port, two needed: the second has nowhere to go.
    const failure = await allocatePorts(NODE_ID, {}, [GAME, QUERY]).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PlatterError);
    expect((failure as PlatterError).code).toBe('no_allocation_available');
  });

  it('leaves no reservation behind when part of the request fails', async () => {
    const base = await freePort();
    await setRange(base, base);

    await allocatePorts(NODE_ID, {}, [GAME, QUERY]).catch(() => undefined);

    const rows = await prisma.allocation.findMany();
    expect(rows.every((row) => row.portName === null && !row.primary)).toBe(true);
  });
});

describe('releasePorts', () => {
  it('returns a server ports to the free pool', async () => {
    const base = await freePort();
    await setRange(base, base + 4);
    await createServerRow('srv_owner');

    const rows = await allocatePorts(NODE_ID, {}, [GAME, QUERY]);
    await prisma.allocation.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: { serverId: 'srv_owner' },
    });

    expect(await releasePorts('srv_owner')).toBe(2);

    const after = await listAllocations(NODE_ID);
    expect(after).toHaveLength(2);
    expect(after.every((row) => row.serverId === null && row.portName === null)).toBe(true);
    // And they can be handed out again.
    const reused = await allocatePorts(NODE_ID, {}, [GAME]);
    expect(rows.map((row) => row.id)).toContain(reused[0]?.id);
  });
});

describe('listAllocations', () => {
  it('lists a node allocations in port order', async () => {
    const base = await freePort();
    await setRange(base, base + 4);
    await allocatePorts(NODE_ID, {}, [GAME, QUERY]);

    const rows = await listAllocations(NODE_ID);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.hostPort).toBeLessThan(rows[1]?.hostPort ?? 0);
  });
});
