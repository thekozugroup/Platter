import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { minecraftSave } from '../../../../../scripts/fixtures/minecraft-save.mjs';
import type { FastifyInstance } from 'fastify';
import { API_PREFIX, worldVersionSchema } from '@platter/shared';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import { serverDataDir } from '../../lib/paths.js';
import { getDriver } from '../../orchestration/registry.js';
import type { OrchestrationDriver } from '../../orchestration/driver.js';
import { generateApiKey } from '../../plugins/auth.js';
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

let app: FastifyInstance;
let owner: TestUser;
let serverId: string;
let root: string;
let driver: OrchestrationDriver;
let address = 0;
beforeAll(async () => {
  app = await buildTestApp();
});
beforeEach(async () => {
  const nodeId = await ensureTestNode();
  owner = await createTestUser();
  serverId = newId('srv');
  root = serverDataDir(serverId);
  await mkdir(root, { recursive: true });
  driver = await getDriver(nodeId);
  address++;
  await prisma.server.create({
    data: {
      id: serverId,
      ownerId: owner.id,
      nodeId,
      blueprintKey: 'minecraft-java',
      name: 'Island',
      status: 'offline',
      memoryMb: 1024,
      diskMb: 4096,
      cpuCores: 1,
      variables: JSON.stringify({
        TYPE: 'MODRINTH',
        MODRINTH_VERSION: 'Trail100',
        VERSION: '1.21.3',
        RCON_PASSWORD: 'keep-private',
      }),
    },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});
const get = (headers = authHeaders(owner), suffix = '') =>
  app.inject({
    method: 'GET',
    url: API_PREFIX + '/servers/' + serverId + '/world-version' + suffix,
    headers,
    remoteAddress: '192.0.2.' + address,
  });
const settings = (variables: object) =>
  prisma.server.update({ where: { id: serverId }, data: { variables: JSON.stringify(variables) } });
async function save(release = '1.21.4', level = 'world', snapshot = 0) {
  await mkdir(join(root, level), { recursive: true });
  const body = minecraftSave(release, snapshot);
  await writeFile(join(root, level, 'level.dat'), body);
  return body;
}

it('compares the recorded Java label with a numeric game target, never the pack label', async () => {
  const bytes = await save();
  const response = await get();
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(worldVersionSchema.parse(response.json())).toMatchObject({
    serverId,
    status: 'known',
    version: '1.21.4',
    targetVersion: '1.21.3',
    relation: 'newer',
    dataVersion: 4189,
  });
  expect(response.body).not.toMatch(/private|Trail100|override|level\.dat|\/servers\//i);
  expect(await readFile(join(root, 'world', 'level.dat'))).toEqual(bytes);
  for (const [VERSION, relation] of [
    ['1.21.4', 'same'],
    ['1.21.11', 'older'],
    ['26.1', 'older'],
    ['LATEST', 'unknown'],
    ['1.21-pre1', 'unknown'],
  ]) {
    await settings({ VERSION });
    expect((await get()).json()).toMatchObject({
      relation,
      targetVersion: relation === 'unknown' ? null : VERSION,
    });
  }
});

it('checks only a single explicitly selected primary save and never accepts a caller path', async () => {
  await save('26.1', 'private-world');
  await save('1.21.4', 'DIM-1');
  expect((await get()).json()).toMatchObject({ status: 'missing' });
  expect((await get(authHeaders(owner), '?level=private-world')).statusCode).toBe(422);
  await writeFile(
    join(root, 'server.properties'),
    'level-name=private-world\nrcon.password=private-token\n',
  );
  expect((await get()).json()).toMatchObject({ status: 'ambiguous' });
  await settings({ OVERRIDE_SERVER_PROPERTIES: 'false' });
  const response = await get();
  expect(response.body).not.toContain('private');
  expect(response.json()).toMatchObject({ status: 'known', version: '26.1', relation: 'unknown' });
  await writeFile(join(root, 'server.properties'), 'level-name=private-world\nlevel-name=another');
  expect((await get()).json()).toMatchObject({ status: 'ambiguous' });
});

it('rejects malformed settings without falling back to an unrelated default world', async () => {
  await save();
  for (const variables of [
    'not-json',
    '{"LEVEL":12}',
    '{"OVERRIDE_SERVER_PROPERTIES":"maybe"}',
    '{"LEVEL":"../other"}',
  ]) {
    await prisma.server.update({ where: { id: serverId }, data: { variables } });
    const result = await get();
    expect(result.json().status).toBe('ambiguous');
    expect(result.body).not.toContain('1.21.4');
  }
});

it('distinguishes snapshot and missing data, damaged gzip, and symbolic links', async () => {
  await save('26.1', 'world', 1);
  expect((await get()).json().status).toBe('unsupported');
  await writeFile(join(root, 'world', 'level.dat'), Buffer.from('private corrupt data'));
  expect((await get()).json().status).toBe('unavailable');
  await save('26.1', 'outside');
  await symlink('outside', join(root, 'link'));
  await settings({ LEVEL: 'link' });
  const report = await get();
  expect(report.json().status).toBe('unavailable');
  expect(report.body).not.toContain('26.1');
});

it('checks both file access and server visibility before any Docker reads', async () => {
  const inspect = vi.spyOn(driver, 'inspect');
  for (const scope of ['server.view', 'files.read']) {
    const { token, tokenHash, prefix } = generateApiKey();
    await prisma.apiKey.create({
      data: {
        id: newId('key'),
        userId: owner.id,
        name: 'test',
        tokenHash,
        prefix,
        scopes: JSON.stringify([scope]),
      },
    });
    expect((await get(apiKeyHeaders(token))).statusCode).toBe(403);
  }
  expect((await get(authHeaders(await createTestUser('member')))).statusCode).toBe(404);
  expect(inspect).not.toHaveBeenCalled();
});

it('refuses active, suspended, transitioning, booting or non-Java games and busy servers', async () => {
  const inspect = vi.spyOn(driver, 'inspect');
  const update = async (data: Record<string, unknown>) =>
    prisma.server.update({ where: { id: serverId }, data });
  await withServerLock(serverId, async () => {
    expect((await get()).statusCode).toBe(409);
  });
  for (const status of ['running', 'restarting', 'provisioning']) {
    await update({ status });
    expect((await get()).statusCode).toBe(409);
  }
  await update({ status: 'offline', suspended: true });
  expect((await get()).statusCode).toBe(409);
  await update({ suspended: false, blueprintKey: 'minecraft-bedrock' });
  expect((await get()).statusCode).toBe(400);
  expect(inspect).not.toHaveBeenCalled();
  await update({ blueprintKey: 'minecraft-java' });
  const state = await driver.inspect(serverId);
  inspect.mockResolvedValueOnce({ ...state, running: true, state: 'running' });
  expect((await get()).statusCode).toBe(409);
});

it.each(['revoked', 'signed out', 'replaced', 'new run', 'configuration'])(
  'withholds an observed save after %s',
  async (change) => {
    const member = await createTestUser('member');
    const grant = await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId,
        userId: member.id,
        permissions: '["files.read","server.view"]',
      },
    });
    await save();
    const before = await driver.inspect(serverId);
    const inspect = vi
      .spyOn(driver, 'inspect')
      .mockResolvedValueOnce(before)
      .mockImplementationOnce(async () => {
        if (change === 'revoked') await prisma.serverSubuser.delete({ where: { id: grant.id } });
        if (change === 'signed out')
          await prisma.session.updateMany({
            where: { userId: member.id },
            data: { revokedAt: new Date() },
          });
        if (change === 'configuration') await settings({ VERSION: '26.1' });
        if (change === 'replaced')
          return { ...before, exists: true, state: 'exited', id: 'another' };
        if (change === 'new run') return { ...before, startedAt: new Date().toISOString() };
        return before;
      });
    const result = await get(authHeaders(member));
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(result.statusCode).toBe(
      change === 'revoked' ? 403 : change === 'signed out' ? 401 : 409,
    );
    expect(result.body).not.toContain('1.21.4');
  },
);
