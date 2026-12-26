import { API_PREFIX, serverSchema } from '@platter/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildEnvironment, getBlueprint } from '../../services/blueprints.js';
import { withServerLock } from '../../services/lifecycle.js';
import {
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
} from '../helpers.js';

// Keep the install deferred. Exercise the real saved environment without
// pulling an image, launching any game or accepting the game's terms.
let app: FastifyInstance;
let headers: ReturnType<typeof authHeaders>;
const base = API_PREFIX + '/servers';
const blueprintKey = 'minecraft-bedrock';
const create = (version: string, ports: Record<string, number>, ip = '') =>
  app.inject({
    method: 'POST',
    url: base,
    headers,
    payload: {
      name: 'Bedrock network',
      blueprintKey,
      startOnCreate: false,
      autoStart: false,
      autoRestart: false,
      variables: { VERSION: version, EULA: 'false', SERVER_PUBLIC_IP: ip },
      ports,
    },
  });

beforeAll(async () => {
  app = await buildTestApp();
  await ensureTestNode();
  headers = authHeaders(await createTestUser());
});

afterAll(async () => {
  await resetDatabase();
  await app.close();
  await closeTestHarness();
});

it('creates one matched UDP/TCP pair for a current Bedrock version', async () => {
  const result = await create('LATEST', { game: 26853 }, '192.0.2.22');
  expect(result.statusCode).toBe(201);
  const current = serverSchema.parse(result.json());
  expect(
    current.allocations.map((p) => [p.name, p.protocol, p.primary, p.hostPort, p.containerPort]),
  ).toEqual([
    ['game', 'udp', true, 26853, 26853],
    ['signal', 'tcp', false, 26853, 26853],
  ]);
  expect(buildEnvironment(getBlueprint(blueprintKey), current.variables, current)).toMatchObject({
    SERVER_PORT: '26853',
    SERVER_UDP_PORTS: '26853',
    SERVER_PUBLIC_IP: '192.0.2.22',
    EULA: 'false',
  });
});

it('keeps deferred installs on UDP until explicit confirmation, even after saving LATEST', async () => {
  const blueprint = getBlueprint(blueprintKey);
  const old = await create('1.20.60.04', { game: 26854 });
  expect(old.statusCode).toBe(201);
  const prior = serverSchema.parse(old.json());
  expect(prior.status).toBe('provisioning');
  expect(prior.bedrockIssue).toBeUndefined();
  expect(prior.connectString).toContain(':26854');
  expect(prior.allocations).toHaveLength(1);
  const env = buildEnvironment(blueprint, prior.variables, prior);
  expect(env).toMatchObject({ SERVER_PORT: '19132', EULA: 'false' });
  expect(env).not.toHaveProperty('SERVER_UDP_PORTS');
  expect(env).not.toHaveProperty('SERVER_PUBLIC_IP');
  const url = base + '/' + prior.id;
  const select = await app.inject({
    method: 'PATCH',
    url,
    headers,
    payload: { variables: { VERSION: 'LATEST' }, expectedSettingsRevision: prior.settingsRevision },
  });
  expect(select.statusCode).toBe(200);
  const updated = serverSchema.parse(select.json());
  expect(updated.allocations).toEqual(prior.allocations);
  expect(updated).toMatchObject({ bedrockIssue: 'tcp', connectString: null });
  const blocked = await app.inject({
    method: 'POST',
    url: url + '/power',
    headers,
    payload: { action: 'start' },
  });
  expect(blocked.statusCode).toBe(409);
  expect(blocked.body).toContain('TCP');
  const waiting = await app.inject({ method: 'GET', url, headers });
  expect(serverSchema.parse(waiting.json())).toMatchObject({
    status: 'provisioning',
    installedAt: null,
    containerId: null,
    bedrockIssue: 'tcp',
    settingsRevision: updated.settingsRevision,
  });
  expect(() => buildEnvironment(blueprint, updated.variables, updated)).toThrow(/TCP/);
  const enable = () =>
    app.inject({
      method: 'POST',
      url: url + '/network/bedrock-signal',
      headers,
      payload: {
        enableTcp: true,
        expectedGamePort: 26854,
        publicIp: '192.0.2.24',
        expectedSettingsRevision: updated.settingsRevision,
      },
    });
  await withServerLock(prior.id, async () => {
    expect((await enable()).statusCode).toBe(409);
  });
  expect((await enable()).statusCode).toBe(200);
  const read = await app.inject({ method: 'GET', url, headers });
  expect(read.statusCode).toBe(200);
  const after = serverSchema.parse(read.json());
  expect(after).toMatchObject({ status: 'provisioning', containerId: null, installedAt: null });
  expect(after.allocations).toHaveLength(2);
  expect(after.connectString).toBe('192.0.2.24:26854');
  expect(after.bedrockIssue).toBeUndefined();
  expect(buildEnvironment(blueprint, after.variables, after)).toMatchObject({
    SERVER_PORT: '26854',
    SERVER_UDP_PORTS: '26854',
    SERVER_PUBLIC_IP: '192.0.2.24',
    EULA: 'false',
  });
});

it('rejects incompatible and incomplete port and address choices at creation', async () => {
  expect((await create('1.26.63.1', { game: 26855 })).statusCode).toBe(422);
  expect((await create('LATEST', { game: 26856 })).statusCode).toBe(422);
  expect((await create('1.20.60.04', { game: 26857, signal: 26857 })).statusCode).toBe(422);
});
