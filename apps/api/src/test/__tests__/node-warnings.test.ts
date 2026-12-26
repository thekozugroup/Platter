import { afterAll, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { prisma } from '../../db.js';
import { getDriver } from '../../orchestration/registry.js';
import {
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
} from '../helpers.js';

const app = await buildTestApp();
afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
  await closeTestHarness();
});

it('surfaces untrusted container accounting only to node operators without changing placement', async () => {
  await resetDatabase();
  const nodeId = await ensureTestNode();
  const driver = await getDriver(nodeId);
  const admin = await createTestUser('admin');
  const member = await createTestUser('member');
  const health = vi.spyOn(driver, 'health').mockResolvedValue({
    reachable: true,
    version: 'test',
    cpuCores: 4,
    memoryTotalMb: 1024,
    containersRunning: 1,
    resourceWarnings: ['cgroups_disabled'],
    error: null,
  });
  for (const [method, suffix] of [
    ['GET', 'capacity'],
    ['POST', 'test'],
  ] as const) {
    const url = API_PREFIX + '/nodes/' + nodeId + '/' + suffix;
    const denied = await app.inject({ method, url, headers: authHeaders(member) });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain('cgroups_disabled');
    const response = await app.inject({ method, url, headers: authHeaders(admin) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      resourceWarnings: ['cgroups_disabled'],
      containersRunning: 1,
    });
  }
  expect(health).toHaveBeenCalledTimes(2);
  expect((await prisma.node.findUniqueOrThrow({ where: { id: nodeId } })).status).toBe('online');
});

it('counts one number per occupied port within the automatic range across both protocols', async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  const nodeId = await ensureTestNode();
  const admin = await createTestUser('admin');
  await prisma.node.update({
    where: { id: nodeId },
    data: { portRangeStart: 25200, portRangeEnd: 25202 },
  });
  const serverId = 'srv_port_capacity';
  await prisma.server.create({
    data: {
      id: serverId,
      nodeId,
      ownerId: admin.id,
      name: 'Paired',
      blueprintKey: 'minecraft-bedrock',
      memoryMb: 512,
      diskMb: 1024,
      cpuCores: 1,
      status: 'provisioning',
    },
  });
  await prisma.allocation.createMany({
    data: [
      {
        id: 'a1',
        nodeId,
        serverId,
        protocol: 'udp',
        hostPort: 25200,
        portName: 'game',
        primary: true,
      },
      { id: 'a2', nodeId, serverId, protocol: 'tcp', hostPort: 25200, portName: 'signal' },
      { id: 'a3', nodeId, serverId, protocol: 'udp', hostPort: 25202 },
      { id: 'a4', nodeId, serverId, protocol: 'udp', hostPort: 25205 },
      { id: 'a5', nodeId, protocol: 'tcp', hostPort: 25201 },
    ],
  });
  const result = await app.inject({
    method: 'GET',
    url: API_PREFIX + '/nodes/' + nodeId + '/capacity',
    headers: authHeaders(admin),
  });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ portsUsed: 2, portsTotal: 3 });
});
