import { createServer } from 'node:net';
import { API_PREFIX, type BlueprintPort } from '@platter/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import { getDriver } from '../../orchestration/registry.js';
import { generateApiKey } from '../../plugins/auth.js';
import { allocatePorts, releaseReservations } from '../../services/allocations.js';
import { withServerLock } from '../../services/lifecycle.js';
import {
  apiKeyHeaders,
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
  type TestUser,
} from '../helpers.js';

const game: BlueprintPort = {
  name: 'game',
  label: 'Game',
  protocol: 'udp',
  containerPort: 19132,
  primary: true,
};
const signal: BlueprintPort = {
  ...game,
  name: 'signal',
  label: 'Signaling',
  protocol: 'tcp',
  primary: false,
};
const legacy = {
  VERSION: 'LATEST',
  EULA: 'false',
  OPS: 'Private test value',
  ALLOW_LIST: 'true',
  CUSTOM: 'keep',
};
const blueprintKey = 'minecraft-bedrock';
const port = 24271;
const ip = '192.0.2.2';
const id = newId('srv');
const base = `${API_PREFIX}/servers/${id}`;
const network = base + '/network';
let app: FastifyInstance;
let owner: TestUser;
let nodeId: string;
let revision: string;

const snapshot = () =>
  prisma.server.findUniqueOrThrow({
    where: { id },
    include: { allocations: { orderBy: { primary: 'desc' } } },
  });
const get = () => app.inject({ method: 'GET', url: base, headers: authHeaders(owner) });
const enable = (
  changes: Record<string, unknown> = {},
  headers = authHeaders(owner) as Record<string, string>,
) =>
  app.inject({
    method: 'POST',
    url: network + '/bedrock-signal',
    headers,
    payload: {
      expectedGamePort: port,
      enableTcp: true,
      expectedSettingsRevision: revision,
      publicIp: ip,
      ...changes,
    },
  });
const move = (name: string, hostPort: number) =>
  app.inject({
    method: 'PATCH',
    url: network + '/allocations/' + name,
    headers: authHeaders(owner),
    payload: { hostPort },
  });
const pair = (n: number) =>
  ['game', 'signal'].map((name, i) => ({
    name,
    hostIp: '0.0.0.0',
    hostPort: n,
    containerPort: n,
    protocol: i ? 'tcp' : 'udp',
    primary: i === 0,
  }));

beforeAll(async () => {
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});
beforeEach(async () => {
  nodeId = await ensureTestNode();
  owner = await createTestUser();
  await prisma.server.create({
    data: {
      id,
      nodeId,
      ownerId: owner.id,
      blueprintKey,
      name: 'Legacy',
      status: 'offline',
      memoryMb: 2048,
      diskMb: 4096,
      cpuCores: 1,
      variables: JSON.stringify(legacy),
      allocations: {
        create: {
          id: newId('alc'),
          nodeId,
          hostPort: port,
          protocol: 'udp',
          portName: 'game',
          primary: true,
        },
      },
    },
  });
  const response = await get();
  expect(response.statusCode).toBe(200);
  revision = response.json().settingsRevision;
  expect(revision).toHaveLength(43);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});

it('pairs only declared Bedrock transports and rejects conflicting explicit ports', async () => {
  const claim = (ports: Record<string, number>, roles = [game, signal]) =>
    allocatePorts(nodeId, ports, roles, blueprintKey);
  const conflict = { code: 'no_allocation_available' };
  await expect(claim({ game: port + 1, signal: port + 2 })).rejects.toMatchObject(conflict);
  await expect(claim({ signal: port })).rejects.toMatchObject(conflict);
  expect(await prisma.allocation.count()).toBe(1);
  const held = await claim({ signal: port + 1 });
  expect(held.map((x) => [x.protocol, x.hostPort, x.primary])).toEqual([
    ['udp', port + 1, true],
    ['tcp', port + 1, false],
  ]);
  await releaseReservations(held);
  const old = await claim({ game: port + 1 }, [game]);
  expect(old).toHaveLength(1);
  await releaseReservations(old);
});

it('requires explicit migration, reuses a free row and moves both bindings from either role', async () => {
  const moved = await move('game', port + 1);
  expect(moved.statusCode).toBe(200);
  expect(moved.json().allocation).toMatchObject({
    hostPort: port + 1,
    containerPort: 19132,
    protocol: 'udp',
  });
  expect(moved.json()).not.toHaveProperty('pairedAllocation');
  expect((await enable()).statusCode).toBe(409);
  expect((await snapshot()).allocations).toHaveLength(1);
  const spare = await prisma.allocation.create({
    data: { id: newId('alc'), nodeId, hostPort: port + 1, protocol: 'tcp' },
  });
  const result = await enable({ expectedGamePort: port + 1 });
  expect(result.statusCode).toBe(200);
  const [allocation, pairedAllocation] = pair(port + 1);
  expect(result.json()).toEqual({ allocation, pairedAllocation, requiresRestart: false });
  const row = await snapshot();
  expect(row.allocations[1]?.id).toBe(spare.id);
  expect(JSON.parse(row.variables)).toEqual({ ...legacy, SERVER_PUBLIC_IP: ip });
  expect(row.status).toBe('offline');
  const after = (await get()).json();
  expect(after.settingsRevision).not.toBe(revision);
  expect(after.allocations).toEqual(pair(port + 1));
  expect(
    (await enable({ expectedGamePort: port + 1, expectedSettingsRevision: after.settingsRevision }))
      .statusCode,
  ).toBe(409);
  const logs = await prisma.auditLog.findMany({
    where: { targetId: id, action: 'server.updated' },
  });
  expect(logs).toHaveLength(2);
  expect(JSON.stringify(logs)).not.toContain(ip);
  expect(JSON.stringify(logs)).not.toContain(legacy.OPS);
  for (const [name, n] of [
    ['signal', port + 2],
    ['game', port + 3],
  ] as const) {
    const edit = await move(name, n);
    expect(edit.statusCode).toBe(200);
    expect(edit.json().requiresRestart).toBe(false);
    expect([edit.json().allocation, edit.json().pairedAllocation]).toEqual(
      expect.arrayContaining(pair(n)),
    );
    expect((await get()).json().allocations).toEqual(pair(n));
    const view = await app.inject({
      method: 'GET',
      url: network + '/allocations',
      headers: authHeaders(owner),
    });
    expect(view.json().data).toEqual(pair(n));
  }
});

it('rejects malformed consent, stale settings, incompatible versions and invalid saved variables', async () => {
  for (const change of [
    { enableTcp: false },
    { expectedGamePort: 0 },
    { extra: true },
    { publicIp: 'localhost' },
    { publicIp: '127.0.0.1' },
    { expectedSettingsRevision: undefined },
  ]) {
    expect((await enable(change)).statusCode).toBe(422);
  }
  for (const variables of [
    ...['1.26.60.1', '1.20.60.04', 'EXISTING', '1.26.70beta', ''].map((VERSION) =>
      JSON.stringify({ ...legacy, VERSION }),
    ),
    '{"VERSION":1}',
    '{',
    '[]',
    'null',
    '{"VERSION":"LATEST","other":false}',
  ]) {
    await prisma.server.update({ where: { id }, data: { variables } });
    const before = await snapshot();
    expect((await enable()).statusCode).toBe(409);
    const expectedSettingsRevision = (await get()).json().settingsRevision;
    expect((await enable({ expectedSettingsRevision })).statusCode).toBe(409);
    expect(await snapshot()).toEqual(before);
  }
});

it('refuses reserved ports, busy operations and running or suspended servers without a partial change', async () => {
  const before = await snapshot();
  await prisma.allocation.create({
    data: { id: newId('alc'), nodeId, hostPort: port, protocol: 'tcp', portName: 'in-flight' },
  });
  const blocked = await enable();
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json().error.code).toBe('no_allocation_available');
  expect(await snapshot()).toEqual(before);
  await prisma.allocation.deleteMany({ where: { serverId: null } });
  await withServerLock(id, async () => {
    expect((await enable()).statusCode).toBe(409);
  });
  const driver = await getDriver(nodeId);
  const state = await driver.inspect(id);
  vi.spyOn(driver, 'inspect').mockResolvedValueOnce({
    ...state,
    exists: true,
    state: 'running',
    running: true,
  });
  expect((await enable()).statusCode).toBe(409);
  for (const data of [
    { status: 'starting' },
    { status: 'running' },
    { status: 'offline', suspended: true },
  ]) {
    await prisma.server.update({ where: { id }, data });
    expect((await enable()).statusCode).toBe(409);
  }
  expect((await snapshot()).allocations).toEqual(before.allocations);
  expect(await prisma.auditLog.count({ where: { targetId: id, action: 'server.updated' } })).toBe(
    0,
  );
});

it('requires an active browser session with all three permissions, checked again after inspection', async () => {
  const before = await snapshot();
  const { token, prefix, tokenHash } = generateApiKey();
  await prisma.apiKey.create({
    data: { id: newId('key'), userId: owner.id, name: 'test key', prefix, tokenHash, scopes: '[]' },
  });
  expect((await enable({}, apiKeyHeaders(token))).statusCode).toBe(403);
  const sub = await createTestUser('member');
  const grants = ['server.view', 'settings.write', 'server.update'];
  const subId = newId('sub');
  await prisma.serverSubuser.create({
    data: { id: subId, serverId: id, userId: sub.id, permissions: '[]' },
  });
  const grant = (held: string[]) =>
    prisma.serverSubuser.update({
      where: { id: subId },
      data: { permissions: JSON.stringify(held) },
    });
  for (const missing of grants) {
    await grant(grants.filter((x) => x !== missing));
    expect(
      (await enable({ expectedSettingsRevision: 's'.repeat(43) }, authHeaders(sub))).statusCode,
    ).toBe(403);
  }
  await grant(grants);
  const driver = await getDriver(nodeId);
  const state = await driver.inspect(id);
  const inspect = vi.spyOn(driver, 'inspect').mockImplementationOnce(async () => {
    await grant(['server.view']);
    return state;
  });
  expect((await enable({}, authHeaders(sub))).statusCode).toBe(403);
  expect(inspect).toHaveBeenCalled();
  inspect.mockImplementationOnce(async () => {
    await prisma.session.updateMany({
      where: { userId: owner.id },
      data: { revokedAt: new Date() },
    });
    return state;
  });
  expect((await enable()).statusCode).toBe(401);
  expect(await snapshot()).toEqual(before);
});

it('fences concurrent settings changes and refuses a port occupied by a local TCP listener', async () => {
  const driver = await getDriver(nodeId);
  const state = await driver.inspect(id);
  vi.spyOn(driver, 'inspect').mockImplementationOnce(async () => {
    await prisma.server.update({ where: { id }, data: { description: 'A concurrent edit' } });
    return state;
  });
  expect((await enable()).statusCode).toBe(409);
  expect((await snapshot()).allocations).toHaveLength(1);
  const listener = createServer();
  await new Promise<void>((resolve, reject) =>
    listener.on('error', reject).listen(0, '127.0.0.1', resolve),
  );
  try {
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing listener port');
    await prisma.node.update({ where: { id: nodeId }, data: { endpoint: '/mock.sock' } });
    await prisma.allocation.updateMany({ where: { serverId: id }, data: { hostPort: addr.port } });
    const expectedSettingsRevision = (await get()).json().settingsRevision;
    const result = await enable({ expectedGamePort: addr.port, expectedSettingsRevision });
    expect(result.statusCode).toBe(409);
    expect(result.json().error.code).toBe('no_allocation_available');
    expect((await snapshot()).allocations).toHaveLength(1);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

it('keeps a legacy unnamed game at 19132 and assigns an explicit name only on migration', async () => {
  await prisma.allocation.updateMany({ where: { serverId: id }, data: { portName: null } });
  expect((await get()).json().allocations).toEqual([{ ...pair(port)[0], containerPort: 19132 }]);
  const response = await enable();
  expect(response.statusCode).toBe(200);
  expect((await snapshot()).allocations.map((a) => a.portName)).toEqual(['game', 'signal']);
  expect((await get()).json().allocations).toEqual(pair(port));
});

it('prevents an old port edit from splitting a pair created during container inspection', async () => {
  const driver = await getDriver(nodeId);
  const state = await driver.inspect(id);
  vi.spyOn(driver, 'inspect').mockImplementationOnce(async () => {
    await prisma.allocation.create({
      data: {
        id: newId('alc'),
        nodeId,
        serverId: id,
        hostPort: port,
        protocol: 'tcp',
        portName: 'signal',
      },
    });
    return state;
  });
  const denied = await move('game', port + 1);
  expect(denied.statusCode).toBe(409);
  expect((await get()).json().allocations).toEqual(pair(port));
  await prisma.server.update({ where: { id }, data: { status: 'running' } });
  expect((await move('signal', port + 1)).statusCode).toBe(409);
  expect((await get()).json().allocations).toEqual(pair(port));
});

it('rolls back creation of the signal allocation if saving its address fails', async () => {
  const before = await snapshot();
  await prisma.$executeRaw`CREATE TRIGGER bedrock_settings_error BEFORE UPDATE OF variables ON "Server"
   BEGIN SELECT RAISE(ABORT, 'synthetic settings failure'); END`;
  try {
    const rollback = await enable();
    expect(rollback.statusCode, rollback.body).toBe(409);
    expect(rollback.body).not.toContain('synthetic settings failure');
    expect(await snapshot()).toEqual(before);
    expect(await prisma.auditLog.count({ where: { targetId: id, action: 'server.updated' } })).toBe(
      0,
    );
  } finally {
    await prisma.$executeRaw`DROP TRIGGER bedrock_settings_error`;
  }
  expect((await enable()).statusCode).toBe(200);
});

it('shows the same operator-supplied address on the list, detail and Network without directing panel probes to it', async () => {
  const listed = async () => {
    const response = await app.inject({
      method: 'GET',
      url: API_PREFIX + '/servers',
      headers: authHeaders(owner),
    });
    expect(response.statusCode).toBe(200);
    return response.json().data.find((row: { id: string }) => row.id === id);
  };
  const address = async () => {
    const response = await app.inject({ method: 'GET', url: network, headers: authHeaders(owner) });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  expect(await address()).not.toHaveProperty('bedrockSignal');
  expect(await address()).toMatchObject({ bedrockIssue: 'tcp', connectString: null });
  expect((await get()).json()).toMatchObject({ bedrockIssue: 'tcp', connectString: null });
  expect(await listed()).toMatchObject({ bedrockIssue: 'tcp', primaryAddress: null });
  expect((await enable()).statusCode).toBe(200);
  const destination = ip + ':' + port;
  expect((await get()).json().connectString).toBe(destination);
  expect((await listed()).primaryAddress).toBe(destination);
  expect(await address()).toMatchObject({
    ip,
    protocol: 'tcp',
    port,
    bedrockSignal: true,
    connectString: destination,
  });

  // A nonlocal node with a panel-only fallback can be checked without opening any sockets.
  await prisma.node.update({
    where: { id: nodeId },
    data: { endpoint: 'tcp://example.invalid:2376', publicHost: '127.0.0.1' },
  });
  const probe = await app.inject({
    method: 'GET',
    url: network + '/reachability',
    headers: authHeaders(owner),
  });
  expect(probe.statusCode).toBe(200);
  expect(probe.json()).toMatchObject({
    host: '127.0.0.1',
    protocol: 'tcp',
    port,
    listening: null,
    reachability: 'unknown',
  });

  for (const invalid of ['example.com', '<public_ip>', '127.0.0.1', '192.0.2.1:19132']) {
    await prisma.server.update({
      where: { id },
      data: { variables: JSON.stringify({ ...legacy, SERVER_PUBLIC_IP: invalid }) },
    });
    expect(await address()).not.toHaveProperty('bedrockSignal');
    expect(await address()).toMatchObject({ bedrockIssue: 'address', connectString: null });
    expect(await listed()).toMatchObject({ bedrockIssue: 'address', primaryAddress: null });
  }
});

it('requires both port and server grants plus the latest settings to change the player address', async () => {
  expect((await enable()).statusCode).toBe(200);
  const current = (await get()).json().settingsRevision;
  const sub = await createTestUser('member');
  const grant = await prisma.serverSubuser.create({
    data: {
      id: newId('sub'),
      serverId: id,
      userId: sub.id,
      permissions: JSON.stringify(['server.view', 'server.update']),
    },
  });
  const update = (user: TestUser, address: string, expectedSettingsRevision?: string) =>
    app.inject({
      method: 'PATCH',
      url: base,
      headers: authHeaders(user),
      payload: { variables: { SERVER_PUBLIC_IP: address }, expectedSettingsRevision },
    });
  const nextIp = '192.0.2.20';
  expect((await update(sub, nextIp, current)).statusCode).toBe(403);
  expect((await update(owner, nextIp)).statusCode).toBe(409);
  expect((await update(owner, nextIp, revision)).statusCode).toBe(409);
  for (const invalid of [
    '',
    '<public_ipv4>',
    'example.com',
    '127.0.0.1',
    '0.0.0.0',
    '203.0.113.2:32',
  ]) {
    expect((await update(owner, invalid, current)).statusCode).toBe(422);
  }
  expect((await get()).json().connectString).toBe(ip + ':' + port);
  await prisma.serverSubuser.update({
    where: { id: grant.id },
    data: { permissions: JSON.stringify(['server.view', 'server.update', 'settings.write']) },
  });
  const updated = await update(sub, nextIp, current);
  expect(updated.statusCode).toBe(200);
  expect(updated.json().connectString).toBe(nextIp + ':' + port);
  expect((await update(owner, ip, current)).statusCode).toBe(409);
  expect((await snapshot()).allocations).toHaveLength(2);
});
