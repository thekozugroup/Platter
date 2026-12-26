import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Deferred, withTimeout } from '../../lib/async.js';
import { withServerLock } from '../../services/lifecycle.js';
import * as servers from '../../services/servers.js';
import * as scheduler from '../../services/scheduler.js';
import * as storage from '../../lib/storage.js';
import { API_PREFIX, SERVER_PERMISSIONS, PlatterError, type Backup } from '@platter/shared';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import { generateApiKey } from '../../plugins/auth.js';
import {
  apiKeyHeaders,
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
  type TestUser,
  type ScheduleQueries,
} from '../helpers.js';

/**
 * Authorisation regressions, driven through the real HTTP surface.
 *
 * Each case here corresponds to a hole that was open: an API key's scopes were enforced on
 * MCP and ignored by REST, no endpoint could mint a scoped key in the first place, and a
 * read-only collaborator was handed the server's RCON password in the same JSON as its RCON
 * port. They are written against `app.inject` rather than the services because the services
 * were never the problem — the gap was between the credential and the route.
 */

const scheduleQueries: ScheduleQueries = prisma.schedule;
let app: FastifyInstance;
let nodeId: string;

const BASE = API_PREFIX;

beforeAll(async () => {
  app = await buildTestApp();
});

afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

beforeEach(async () => {
  nodeId = await ensureTestNode();
});

afterEach(async () => {
  await resetDatabase();
});

/** Mints a key directly, so a test can pin the scopes without going through the route. */
async function issueKey(userId: string, scopes: readonly string[]): Promise<string> {
  const { token, prefix, tokenHash } = generateApiKey();
  await prisma.apiKey.create({
    data: {
      id: newId('key'),
      userId,
      name: 'test key',
      prefix,
      tokenHash,
      scopes: JSON.stringify(scopes),
    },
  });
  return token;
}

async function createServer(owner: TestUser): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: `${BASE}/servers`,
    headers: authHeaders(owner),
    payload: {
      name: 'Scoped Server',
      blueprintKey: 'minecraft-java',
      nodeId,
      variables: {
        EULA: 'true',
        TYPE: 'PAPER',
        VERSION: '1.21.4',
        RCON_PASSWORD: 'SUPERSECRET-RCON',
      },
      limits: { memoryMb: 2048 },
      startOnCreate: false,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json().id as string;
}

describe('API key scopes on REST', () => {
  /**
   * The audit log is installation-wide for an admin, so scoping it to `server.view` meant an
   * agent key handed out to read one server's status could read every action every user had
   * ever taken — including which servers exist and who owns them. It needs a scope of its own,
   * and an under-scoped key must not be rescued by the operator's role.
   */
  it('refuses the audit log to a key without the audit scope', async () => {
    const admin = await createTestUser('admin');
    const token = await issueKey(admin.id, ['server.view']);

    for (const url of [`${BASE}/audit`, `${BASE}/audit/export`]) {
      const response = await app.inject({ method: 'GET', url, headers: apiKeyHeaders(token) });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('forbidden');
    }

    const scoped = await issueKey(admin.id, ['audit.read']);
    const allowed = await app.inject({
      method: 'GET',
      url: `${BASE}/audit`,
      headers: apiKeyHeaders(scoped),
    });
    expect(allowed.statusCode).toBe(200);
  });

  it('refuses a write with a key scoped only for reads', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const token = await issueKey(owner.id, ['server.view']);

    // The same key over MCP was always refused. This is the REST half of that check.
    const write = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}`,
      headers: apiKeyHeaders(token),
      payload: { description: 'changed by an under-scoped key' },
    });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.code).toBe('forbidden');

    const files = await app.inject({
      method: 'PUT',
      url: `${BASE}/servers/${serverId}/files/content`,
      headers: apiKeyHeaders(token),
      payload: { path: 'SCOPE_BYPASS.txt', content: 'should never be written' },
    });
    expect(files.statusCode).toBe(403);

    const power = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/power`,
      headers: apiKeyHeaders(token),
      payload: { action: 'start' },
    });
    expect(power.statusCode).toBe(403);
  });

  it('still allows what the key is scoped for', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const token = await issueKey(owner.id, ['server.view']);

    const read = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: apiKeyHeaders(token),
    });
    expect(read.statusCode).toBe(200);
  });

  it('leaves an unscoped key with everything its owner can do', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const token = await issueKey(owner.id, []);

    const write = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}`,
      headers: apiKeyHeaders(token),
      payload: { description: 'allowed' },
    });
    expect(write.statusCode).toBe(200);
  });

  it('refuses admin routes to any scoped key — no scope expresses them', async () => {
    const owner = await createTestUser('owner');
    const token = await issueKey(owner.id, ['server.view', 'server.create']);

    const nodes = await app.inject({
      method: 'GET',
      url: `${BASE}/nodes`,
      headers: apiKeyHeaders(token),
    });
    expect(nodes.statusCode).toBe(403);
  });

  it('treats an unparseable scopes column as a grant of nothing', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const { token, prefix, tokenHash } = generateApiKey();
    await prisma.apiKey.create({
      data: {
        id: newId('key'),
        userId: owner.id,
        name: 'corrupt',
        prefix,
        tokenHash,
        scopes: 'not json',
      },
    });

    const read = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: apiKeyHeaders(token),
    });
    expect(read.statusCode).toBe(403);
  });
});

describe('minting a scoped key', () => {
  it('distinguishes unrestricted keys from unreadable stored scopes without returning secrets', async () => {
    const owner = await createTestUser('owner');
    const secrets = await Promise.all(
      [[], ['future.permission'], ['players.read']].map((grants) => issueKey(owner.id, grants)),
    );
    const result = await app.inject({
      method: 'GET',
      url: `${BASE}/auth/keys`,
      headers: authHeaders(owner),
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopes: [], unrestricted: true }),
        expect.objectContaining({ scopes: [], unrestricted: false }),
        expect.objectContaining({ scopes: ['players.read'], unrestricted: false }),
      ]),
    );
    for (const secret of secrets) expect(result.body).not.toContain(secret);
    expect(result.body).not.toContain('tokenHash');
  });

  it('persists the scopes the request asked for', async () => {
    const owner = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/auth/keys`,
      headers: authHeaders(owner),
      payload: { name: 'read only', scopes: ['server.view'] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().scopes).toEqual(['server.view']);
    expect(created.json().unrestricted).toBe(false);

    const row = await prisma.apiKey.findUnique({ where: { id: created.json().id as string } });
    expect(row?.scopes).toBe(JSON.stringify(['server.view']));

    // And the minted token is actually restricted, not merely labelled.
    const serverId = await createServer(owner);
    const write = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}`,
      headers: apiKeyHeaders(created.json().token as string),
      payload: { description: 'nope' },
    });
    expect(write.statusCode).toBe(403);
  });

  it('keeps an unrestricted key unrestricted when no scopes are named', async () => {
    const owner = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/auth/keys`,
      headers: authHeaders(owner),
      payload: { name: 'full access' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().scopes).toEqual([]);
    expect(created.json().unrestricted).toBe(true);
  });

  it('rejects a scope that is not in the vocabulary', async () => {
    const owner = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/auth/keys`,
      headers: authHeaders(owner),
      payload: { name: 'bogus', scopes: ['server.everything'] },
    });
    expect(created.statusCode).toBe(422);
  });
});

describe('player access lists', () => {
  it.each([
    ['minecraft-java', ['OPS', 'WHITELIST']],
    ['minecraft-bedrock', ['OPS', 'ALLOW_LIST_USERS']],
    ['valheim', ['ADMINLIST_IDS', 'PERMITTEDLIST_IDS', 'BANNEDLIST_IDS']],
    ['removed', ['OPS', 'WHITELIST', 'ALLOW_LIST_USERS', 'BANNEDLIST_IDS']],
  ] as const)('limits %s lists to player readers or editors', async (blueprintKey, fields) => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const lists = Object.fromEntries(fields.map((key) => [key, 'PrivatePlayer']));
    const publicFields = { MAX_PLAYERS: '8', ENABLE_WHITELIST: 'true', ALLOW_LIST: 'true' };
    await prisma.server.update({
      where: { id: serverId },
      data: {
        blueprintKey,
        variables: JSON.stringify({ ...lists, ...publicFields }),
      },
    });
    const url = `${BASE}/servers/${serverId}`;
    for (const scope of ['settings.read', 'players.read', 'server.update']) {
      const key = await issueKey(owner.id, ['server.view', scope]);
      const response = await app.inject({ method: 'GET', url, headers: apiKeyHeaders(key) });
      expect(response.statusCode).toBe(200);
      expect(response.json().variables).toMatchObject(publicFields);
      if (scope === 'settings.read') {
        expect(response.body).not.toContain('PrivatePlayer');
        expect(response.json().redactedVariables).toEqual(fields);
      } else {
        expect(response.json().variables).toMatchObject(lists);
      }
    }
  });

  it('preserves player access lists across limited reads, unrelated edits and stale echoes after a clear', async () => {
    const owner = await createTestUser('owner');
    const collaborator = await createTestUser('member');
    const serverId = await createServer(owner);
    await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId,
        userId: collaborator.id,
        permissions: JSON.stringify(['server.view']),
      },
    });
    const url = `${BASE}/servers/${serverId}`;
    const edit = async (variables: Record<string, string>) => {
      const response = await app.inject({
        method: 'PATCH',
        url,
        headers: authHeaders(owner),
        payload: { variables },
      });
      expect(response.statusCode).toBe(200);
      return response.json().variables;
    };
    await edit({ OPS: 'Ada', WHITELIST: 'Bea' });
    const key = await issueKey(collaborator.id, ['server.view', 'players.read', 'server.update']);
    const response = await app.inject({ method: 'GET', url, headers: apiKeyHeaders(key) });
    expect(response.statusCode).toBe(200);
    const hidden = { OPS: '[redacted]', WHITELIST: '[redacted]' };
    expect(response.json().variables).toMatchObject(hidden);
    expect(await edit({ ...hidden, MOTD: 'Welcome' })).toMatchObject({
      OPS: 'Ada',
      WHITELIST: 'Bea',
    });
    // Empty optional fields are omitted. Neither omission nor stale
    // placeholders may put back an old grant or drop a newer one.
    await edit({ OPS: '', WHITELIST: 'Cam' });
    await edit({ MOTD: 'New settings' });
    await edit({ ...hidden, MOTD: 'Welcome back' });
    const saved = await prisma.server.findUniqueOrThrow({ where: { id: serverId } });
    const values = JSON.parse(saved.variables);
    expect(values).not.toHaveProperty('OPS');
    expect(values).toMatchObject({ WHITELIST: 'Cam', MOTD: 'Welcome back' });
  });

  it('respects the creator key scopes on the player access lists returned at creation', async () => {
    const owner = await createTestUser('owner');
    const token = await issueKey(owner.id, ['server.create', 'server.view']);
    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: apiKeyHeaders(token),
      payload: {
        name: 'Private',
        blueprintKey: 'minecraft-bedrock',
        nodeId,
        variables: {
          EULA: 'false',
          SERVER_PUBLIC_IP: '192.0.2.5',
          ALLOW_LIST: 'true',
          ALLOW_LIST_USERS: 'PrivatePlayer',
        },
        startOnCreate: false,
      },
    });
    expect(response.statusCode).toBe(201);
    expect(response.body).not.toContain('PrivatePlayer');
    expect(response.json().permissions).toEqual(['server.view']);
    const saved = await prisma.server.findUniqueOrThrow({ where: { id: response.json().id } });
    expect(JSON.parse(saved.variables).ALLOW_LIST_USERS).toBe('PrivatePlayer');
  });
});

describe('secret blueprint variables', () => {
  it('never sends a password-typed variable to a read-only collaborator', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    const collaborator = await createTestUser('member');
    await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId,
        userId: collaborator.id,
        permissions: JSON.stringify(['server.view']),
      },
    });

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(collaborator),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    // The RCON port is in the same payload, so the password reaching it is a direct route
    // to `op <self>` past every permission this account was given.
    expect(body.variables.RCON_PASSWORD).toBe('[redacted]');
    expect(JSON.stringify(body)).not.toContain('SUPERSECRET-RCON');
    expect(body.redactedVariables).toContain('RCON_PASSWORD');
  });

  it('still redacts when the blueprint that declared the secret is gone', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    // An operator removing a blueprint file, or an upgrade dropping one, used to turn the
    // whole variable map back into cleartext: the "which variables are secret" question was
    // answered from the blueprint, and a missing blueprint answered "none of them".
    await prisma.server.update({
      where: { id: serverId },
      data: { blueprintKey: 'blueprint-that-was-removed' },
    });

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(owner),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().variables.RCON_PASSWORD).toBe('[redacted]');
    expect(JSON.stringify(response.json())).not.toContain('SUPERSECRET-RCON');
  });

  it('does not let the redaction placeholder overwrite the real secret', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    // Exactly what a settings form that round-trips its whole variable map submits.
    const update = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(owner),
      payload: { variables: { RCON_PASSWORD: '[redacted]', MOTD: 'Hello' } },
    });
    expect(update.statusCode).toBe(200);

    const row = await prisma.server.findUnique({ where: { id: serverId } });
    expect(JSON.parse(row?.variables ?? '{}').RCON_PASSWORD).toBe('SUPERSECRET-RCON');
  });

  it('still accepts a genuinely new secret', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    const update = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(owner),
      payload: { variables: { RCON_PASSWORD: 'a-new-password' } },
    });
    expect(update.statusCode).toBe(200);

    const row = await prisma.server.findUnique({ where: { id: serverId } });
    expect(JSON.parse(row?.variables ?? '{}').RCON_PASSWORD).toBe('a-new-password');
  });
});

describe('settings writes after the authorization snapshot', () => {
  function beforeSave(change: () => Promise<unknown>) {
    const update = servers.updateServer;
    return vi.spyOn(servers, 'updateServer').mockImplementationOnce(async (...args) => {
      await change();
      return update(...args);
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it('keeps cleared credentials absent after a stale placeholder, without reserving ordinary text', async () => {
    const owner = await createTestUser();
    const id = await createServer(owner);
    const edit = (variables: Record<string, string>) =>
      app.inject({
        method: 'PATCH',
        url: `${BASE}/servers/${id}`,
        headers: authHeaders(owner),
        payload: { variables },
      });
    expect((await edit({ RCON_PASSWORD: '' })).statusCode).toBe(200);
    const result = await edit({ RCON_PASSWORD: '[redacted]', MOTD: '[redacted]' });
    expect(result.statusCode).toBe(200);
    const row = await prisma.server.findUniqueOrThrow({ where: { id } });
    expect(JSON.parse(row.variables)).not.toHaveProperty('RCON_PASSWORD');
    expect(JSON.parse(row.variables).MOTD).toBe('[redacted]');
  });

  it('keeps newer omitted limits, rejects competing edits and preserves unrelated changes', async () => {
    const owner = await createTestUser();
    const id = await createServer(owner);
    const edit = (payload: object) =>
      app.inject({
        method: 'PATCH',
        url: `${BASE}/servers/${id}`,
        headers: authHeaders(owner),
        payload,
      });
    beforeSave(() =>
      prisma.server.update({ where: { id }, data: { cpuCores: 3, swapMb: 123, ioWeight: 231 } }),
    );
    const changed = await edit({ limits: { memoryMb: 3072 } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().limits).toMatchObject({
      memoryMb: 3072,
      cpuCores: 3,
      swapMb: 123,
      ioWeight: 231,
    });
    beforeSave(() => prisma.server.update({ where: { id }, data: { ioWeight: 610 } }));
    expect(
      (await edit({ limits: { ioWeight: 720 }, description: 'must not land' })).statusCode,
    ).toBe(409);
    beforeSave(() => prisma.server.update({ where: { id }, data: { name: 'New name' } }));
    expect((await edit({ name: 'Stale edit' })).statusCode).toBe(409);
    const saved = await prisma.server.findUniqueOrThrow({ where: { id } });
    expect(saved).toMatchObject({ ioWeight: 610, name: 'New name' });
    expect(saved.description).not.toBe('must not land');
  });

  it.each(['grant', 'session', 'scope', 'key'] as const)(
    'refuses a stale %s before changing settings',
    async (kind) => {
      const owner = await createTestUser();
      const id = await createServer(owner);
      const user = await createTestUser('member');
      await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: user.id,
          permissions: JSON.stringify(['server.update']),
        },
      });
      const headers =
        kind === 'key' || kind === 'scope'
          ? apiKeyHeaders(await issueKey(user.id, ['server.update']))
          : authHeaders(user);
      beforeSave(async () => {
        if (kind === 'grant')
          return prisma.serverSubuser.updateMany({
            where: { userId: user.id },
            data: { permissions: '["server.view"]' },
          });
        if (kind === 'session')
          return prisma.session.updateMany({
            where: { userId: user.id },
            data: { revokedAt: new Date() },
          });
        if (kind === 'scope')
          return prisma.apiKey.updateMany({
            where: { userId: user.id },
            data: { scopes: '["server.view"]' },
          });
        return prisma.apiKey.deleteMany({ where: { userId: user.id } });
      });
      const result = await app.inject({
        method: 'PATCH',
        url: `${BASE}/servers/${id}`,
        headers,
        payload: { variables: { OPS: 'Unexpected' } },
      });
      expect([401, 403]).toContain(result.statusCode);
      const row = await prisma.server.findUniqueOrThrow({ where: { id } });
      expect(JSON.parse(row.variables)).not.toHaveProperty('OPS');
    },
  );

  it('refuses a launch edit while the lifecycle has captured settings, still allowing a rename', async () => {
    const owner = await createTestUser();
    const id = await createServer(owner);
    const edit = (payload: object) =>
      app.inject({
        method: 'PATCH',
        url: `${BASE}/servers/${id}`,
        headers: authHeaders(owner),
        payload,
      });
    await withServerLock(id, async () => {
      expect((await edit({ variables: { RCON_PASSWORD: 'replacement' } })).statusCode).toBe(409);
      expect((await edit({ limits: { memoryMb: 4096 } })).statusCode).toBe(409);
      expect((await edit({ name: 'Still allowed' })).statusCode).toBe(200);
    });
    const row = await prisma.server.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ name: 'Still allowed', memoryMb: 2048 });
    expect(JSON.parse(row.variables).RCON_PASSWORD).toBe('SUPERSECRET-RCON');
  });
});

describe('server settings revisions', () => {
  async function editor() {
    const owner = await createTestUser();
    const id = await createServer(owner);
    const url = `${BASE}/servers/${id}`;
    const headers = authHeaders(owner);
    const read = async () => (await app.inject({ method: 'GET', url, headers })).json();
    const patch = async (payload: object) => app.inject({ method: 'PATCH', url, headers, payload });
    return { id, url, read, patch };
  }

  it.each([
    [{ name: 'Saved' }, { name: 'Stale' }],
    [{ limits: { cpuCores: 3 } }, { limits: { cpuCores: 2 } }],
    [{ variables: { OPS: 'New' } }, { variables: { OPS: 'Old' } }],
    [{ variables: { RCON_PASSWORD: 'replacement' } }, { variables: { RCON_PASSWORD: '' } }],
  ])('refuses a conflicting stale editor after a completed save (%#)', async (first, second) => {
    const { read, patch, id } = await editor();
    const { settingsRevision: expectedSettingsRevision } = await read();
    const saved = await patch({ ...first, expectedSettingsRevision });
    expect(saved.statusCode).toBe(200);
    const stale = await patch({ ...second, expectedSettingsRevision });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('conflict');
    expect(await read()).toMatchObject({ settingsRevision: saved.json().settingsRevision });
    expect(saved.json().settingsRevision).not.toBe(expectedSettingsRevision);
    const events = await prisma.auditLog.findMany({
      where: { targetId: id, action: 'server.updated' },
    });
    expect(events.map((e) => JSON.parse(e.metadata))).toEqual([{ fields: Object.keys(first) }]);
    for (const secret of ['SUPERSECRET-RCON', 'replacement', expectedSettingsRevision]) {
      expect(stale.body).not.toContain(secret);
      expect(saved.body).not.toContain(secret);
      expect(JSON.stringify(events)).not.toContain(secret);
    }
  });

  it('tracks exact settings and pack changes, ignores runtime churn and supports older clients', async () => {
    const { id, read, patch } = await editor();
    const expectedSettingsRevision = (await read()).settingsRevision;
    expect(expectedSettingsRevision).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    await prisma.server.update({
      where: { id },
      data: { status: 'running', startedAt: new Date(), containerId: 'test-runtime' },
    });
    expect((await read()).settingsRevision).toBe(expectedSettingsRevision);
    expect((await patch({ expectedSettingsRevision })).statusCode).toBe(422);
    expect((await patch({ expectedSettingsRevision: 'bad', autoStart: true })).statusCode).toBe(
      422,
    );
    expect((await patch({ expectedSettingsRevision, autoRestart: false })).statusCode).toBe(200);
    const updated = await read();
    expect(updated.settingsRevision).not.toBe(expectedSettingsRevision);
    const oldClient = await patch({ description: 'Legacy' });
    expect(oldClient.statusCode).toBe(200);
    expect(oldClient.json().settingsRevision).not.toBe(updated.settingsRevision);
    const row = await prisma.server.findUniqueOrThrow({ where: { id } });
    await prisma.server.update({
      where: { id },
      data: {
        variables: JSON.stringify({
          ...JSON.parse(row.variables),
          MODRINTH_LOADER: 'fabric',
          MODRINTH_VERSION: 'Changed1',
        }),
      },
    });
    expect(
      (
        await patch({
          expectedSettingsRevision: oldClient.json().settingsRevision,
          autoStart: true,
        })
      ).statusCode,
    ).toBe(409);
  });

  it('requires a live grant and never uses a restored grant to resurrect a changed secret', async () => {
    const { id, url, patch, read } = await editor();
    const member = await createTestUser('member');
    const headers = authHeaders(member);
    const grant = await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId: id,
        userId: member.id,
        permissions: '["server.view","server.update"]',
      },
    });
    const setGrant = (permissions: string) =>
      prisma.serverSubuser.update({ where: { id: grant.id }, data: { permissions } });
    const observed = (await app.inject({ method: 'GET', url, headers })).json();
    const attempt = () =>
      app.inject({
        method: 'PATCH',
        url,
        headers,
        payload: {
          expectedSettingsRevision: observed.settingsRevision,
          variables: { RCON_PASSWORD: 'stale' },
        },
      });
    await setGrant('["server.view"]');
    expect((await attempt()).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url, headers })).json()).not.toHaveProperty(
      'settingsRevision',
    );
    expect((await patch({ variables: { RCON_PASSWORD: 'changed while away' } })).statusCode).toBe(
      200,
    );
    await setGrant('["server.view","server.update"]');
    expect((await read()).variables.RCON_PASSWORD).toBe(observed.variables.RCON_PASSWORD);
    expect((await attempt()).statusCode).toBe(409);
    const row = await prisma.server.findUniqueOrThrow({ where: { id } });
    expect(JSON.parse(row.variables).RCON_PASSWORD).toBe('changed while away');
  });
});

describe('admin port binding', () => {
  it('keeps RCON on loopback and the game port on every interface', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    const allocations = await prisma.allocation.findMany({ where: { serverId } });
    const rcon = allocations.find((row) => row.portName === 'rcon');
    const game = allocations.find((row) => row.portName === 'game');

    // RCON is plaintext and a successful auth is arbitrary console execution, so the
    // default must not be "reachable from the whole network".
    expect(rcon?.hostIp).toBe('127.0.0.1');
    expect(game?.hostIp).toBe('0.0.0.0');
  });
});

// =======================================================================================
// Round-three findings. Each of these passed a permission check at the HTTP boundary and
// then reached something that checked nothing — which is the shape all three share.
// =======================================================================================

/** A collaborator on `serverId` holding exactly `permissions`. */
async function addCollaborator(
  serverId: string,
  permissions: readonly string[],
): Promise<TestUser> {
  const user = await createTestUser('member');
  await prisma.serverSubuser.create({
    data: {
      id: newId('sub'),
      serverId,
      userId: user.id,
      permissions: JSON.stringify(permissions),
    },
  });
  return user;
}

describe('browser power grants in server summaries', () => {
  it('scopes shortcuts to the current member on a mixed page without exposing other grants', async () => {
    const owner = await createTestUser('owner');
    const shared = await createServer(owner);
    const member = await addCollaborator(shared, [
      'server.view',
      'server.update',
      'files.read',
      'power.restart',
      'power.invalid',
    ]);
    await addCollaborator(shared, ['server.view', 'power.stop']);
    const own = await createServer(member);
    const list = async (user: TestUser) => {
      const response = await app.inject({
        method: 'GET',
        url: `${BASE}/servers`,
        headers: authHeaders(user),
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toContain('no-store');
      const rows = response.json().data as { id: string; powerPermissions?: string[] }[];
      for (const row of rows) {
        expect(row).not.toHaveProperty('permissions');
        expect(row).not.toHaveProperty('subusers');
      }
      return Object.fromEntries(rows.map((row) => [row.id, row.powerPermissions]));
    };
    const all = ['power.start', 'power.stop', 'power.restart'];
    expect(await list(member)).toEqual({ [shared]: ['power.restart'], [own]: all });
    expect(await list(await createTestUser('admin'))).toEqual({ [shared]: all, [own]: all });
    const viewer = await addCollaborator(shared, ['server.view', 'files.read']);
    expect(await list(viewer)).toEqual({ [shared]: [] });
    await prisma.serverSubuser.updateMany({
      where: { userId: member.id },
      data: { permissions: '["power.stop"]' },
    });
    expect((await list(member))[shared]).toEqual([]);
    await prisma.serverSubuser.updateMany({
      where: { userId: member.id },
      data: { permissions: 'malformed' },
    });
    expect((await list(member))[shared]).toEqual([]);
    const token = await issueKey(owner.id, ['server.view']);
    const byKey = await app.inject({
      method: 'GET',
      url: `${BASE}/servers`,
      headers: apiKeyHeaders(token),
    });
    expect(byKey.statusCode).toBe(200);
    expect(byKey.json().data).toHaveLength(2);
    expect(byKey.body).not.toContain('powerPermissions');
  });
});

describe('Satisfactory game and API ports', () => {
  it('requires settings access and reports both changed bindings to the caller and the audit log', async () => {
    const owner = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(owner),
      payload: {
        name: 'Factory',
        blueprintKey: 'satisfactory',
        nodeId,
        limits: { memoryMb: 8192, diskMb: 25600 },
        startOnCreate: false,
        autoStart: false,
      },
    });
    expect(created.statusCode).toBe(201);
    const serverId = created.json().id as string;
    const viewer = await addCollaborator(serverId, ['server.view']);
    const url = `${BASE}/servers/${serverId}/network/allocations`;
    const bindings = await app.inject({ method: 'GET', url, headers: authHeaders(viewer) });
    expect(bindings.statusCode).toBe(200);
    const rows = bindings.json<{ data: { name: string; hostPort: number }[] }>().data;
    const game = rows.find((row) => row.name === 'game')!;
    expect(rows).toContainEqual(expect.objectContaining({ name: 'api', hostPort: game.hostPort }));
    const hostPort = [27837, 27838, 27839].find((port) =>
      rows.every((row) => port !== row.hostPort),
    )!;
    const edit = (actor: TestUser) =>
      app.inject({
        method: 'PATCH',
        url: url + '/api',
        headers: authHeaders(actor),
        payload: { hostPort },
      });
    expect((await edit(viewer)).statusCode).toBe(403);
    const where = { targetId: serverId, action: 'server.updated' };
    expect(await prisma.auditLog.count({ where })).toBe(0);
    expect(await prisma.allocation.count({ where: { serverId, hostPort: game.hostPort } })).toBe(2);

    const result = await edit(owner);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      allocation: { name: 'api', protocol: 'tcp', hostPort, containerPort: hostPort },
      pairedAllocation: { name: 'game', protocol: 'udp', hostPort, containerPort: hostPort },
      requiresRestart: false,
    });
    expect(await prisma.allocation.count({ where: { serverId, hostPort } })).toBe(2);
    const entry = await prisma.auditLog.findFirstOrThrow({ where });
    expect(JSON.parse(entry.metadata)).toMatchObject({
      portName: 'api',
      hostPort,
      pairedPortName: 'game',
      pairedHostPort: hostPort,
    });
  });
});

describe('a schedule costs what its action costs', () => {
  /**
   * `schedules.write` gated create *and* "run now", and the dispatcher in
   * `services/scheduler.ts` executes with no principal at all — so a collaborator who was
   * refused `POST /command` could store the identical command as a schedule and fire it
   * synchronously. `op <self>` on a Minecraft server is full in-game admin.
   */
  it('refuses a command schedule to a collaborator who may not use the console', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'schedules.write',
    ]);

    const direct = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/command`,
      headers: authHeaders(member),
      payload: { command: 'op member' },
    });
    expect(direct.statusCode).toBe(403);

    const scheduled = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: authHeaders(member),
      payload: {
        name: 'escalate',
        cron: '0 4 * * *',
        timezone: 'UTC',
        action: 'command',
        payload: 'op member',
      },
    });
    expect(scheduled.statusCode).toBe(403);
    expect(await prisma.schedule.count({ where: { serverId } })).toBe(0);
  });

  it('refuses a stop schedule and a backup schedule on the same grounds', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'schedules.write',
    ]);

    for (const action of ['stop', 'restart', 'start', 'backup'] as const) {
      const response = await app.inject({
        method: 'POST',
        url: `${BASE}/servers/${serverId}/schedules`,
        headers: authHeaders(member),
        payload: { name: action, cron: '0 4 * * *', timezone: 'UTC', action },
      });
      expect(response.statusCode, `${action} should need its own permission`).toBe(403);
    }
  });

  it('rejects stale run, edit and delete requests without confusing run history with edits', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const headers = authHeaders(owner);
    const base = `${BASE}/servers/${serverId}/schedules`;
    const created = await app.inject({
      method: 'POST',
      url: base,
      headers,
      payload: { name: 'message', cron: '0 4 * * *', action: 'command', payload: 'say first' },
    });
    expect(created.statusCode).toBe(201);
    const { id, revision } = created.json<{ id: string; revision: string }>();
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    const url = `${base}/${id}`;
    const original = { ...headers, 'X-Platter-Schedule-Revision': revision };

    // A new timer cursor or an older run finishing must not cancel a pending edit.
    await prisma.schedule.update({
      where: { id },
      data: { lastRunAt: new Date(), lastRunStatus: 'success', nextRunAt: new Date() },
    });
    const changed = await app.inject({
      method: 'PATCH',
      url,
      headers: original,
      payload: { payload: 'say second' },
    });
    expect(changed.statusCode).toBe(200);
    const latest = changed.json<{ revision: string }>();
    expect(latest.revision).not.toBe(revision);
    expect(changed.json()).toMatchObject({ lastRunAt: null, lastRunStatus: null });

    const dispatch = vi.spyOn(scheduler, 'runScheduleNow');
    try {
      expect(
        (await app.inject({ method: 'POST', url: `${url}/run`, headers: original })).statusCode,
      ).toBe(409);
      expect(dispatch).not.toHaveBeenCalled();
      expect(
        (await app.inject({ method: 'PATCH', url, headers: original, payload: { enabled: false } }))
          .statusCode,
      ).toBe(409);
      expect((await app.inject({ method: 'DELETE', url, headers: original })).statusCode).toBe(409);
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url,
            headers: { ...headers, 'X-Platter-Schedule-Revision': 'bad' },
          })
        ).statusCode,
      ).toBe(422);
    } finally {
      dispatch.mockRestore();
    }
    const list = await app.inject({ method: 'GET', url: base, headers });
    expect(list.json()).toMatchObject({
      data: [{ id, enabled: true, payload: 'say second', revision: latest.revision }],
    });
    const removed = await app.inject({
      method: 'DELETE',
      url,
      headers: { ...headers, 'X-Platter-Schedule-Revision': latest.revision },
    });
    expect(removed.statusCode).toBe(200);
    expect(await prisma.schedule.findUnique({ where: { id } })).toBeNull();
  });

  it('keeps command text and diagnostics out of schedule reads without the matching permissions', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const base = BASE + '/servers/' + serverId + '/schedules';
    const create = await app.inject({
      method: 'POST',
      url: base,
      headers: authHeaders(owner),
      payload: { name: 'Retry', cron: '0 3 * * *', action: 'command', payload: 'say private-test' },
    });
    const { id, revision } = create.json<{ id: string; revision: string }>();
    await prisma.schedule.update({
      where: { id },
      data: { lastRunStatus: 'unknown', lastRunError: 'private-engine-output' },
    });
    const reader = await addCollaborator(serverId, ['server.view', 'schedules.read']);
    const writer = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'schedules.write',
      'backups.create',
    ]);
    const operator = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'console.write',
    ]);
    const token = await issueKey(owner.id, ['server.view', 'schedules.read']);
    for (const headers of [
      authHeaders(reader),
      apiKeyHeaders(token),
      authHeaders(writer),
      authHeaders(operator),
      authHeaders(owner),
    ]) {
      const list = await app.inject({ method: 'GET', url: base, headers });
      const item = await app.inject({ method: 'GET', url: base + '/' + id, headers });
      expect(item.statusCode).toBe(200);
      expect(item.headers['cache-control']).toBe('no-store');
      expect(list.json()).toMatchObject({ data: [item.json()] });
      expect(item.body + list.body).not.toContain('private-engine-output');
      expect(item.json()).toMatchObject({ lastRunStatus: 'unknown', lastRunError: null });
    }
    const get = async (headers: ReturnType<typeof authHeaders>) =>
      (await app.inject({ method: 'GET', url: base + '/' + id, headers })).json();
    for (const headers of [authHeaders(reader), apiKeyHeaders(token)]) {
      const info = await get(headers);
      expect(info.payload).toBeNull();
      expect(info.revision).toBeUndefined();
    }
    const restricted = await get(authHeaders(writer));
    expect(restricted).toMatchObject({ payload: null, revision });
    const allowed = await get(authHeaders(operator));
    expect(allowed.payload).toBe('say private-test');
    expect(allowed.revision).toBeUndefined();
    expect(await get(authHeaders(owner))).toMatchObject({ payload: 'say private-test', revision });
    const unauthorized = await app.inject({
      method: 'POST',
      url: base + '/' + id + '/run',
      headers: { ...authHeaders(writer), 'X-Platter-Schedule-Revision': revision },
      payload: { confirmUnknownAt: null },
    });
    expect(unauthorized.statusCode).toBe(403);
    const replacement = await app.inject({
      method: 'PATCH',
      url: base + '/' + id,
      headers: authHeaders(writer),
      payload: { action: 'backup', payload: 'unused' },
    });
    expect(replacement.json()).toMatchObject({ action: 'backup', payload: null });
    expect((await prisma.schedule.findUniqueOrThrow({ where: { id } })).payload).toBeNull();
  });

  it('anchors the next refresh to the server clock for a read-only collaborator', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const reader = await addCollaborator(serverId, ['server.view', 'schedules.read']);
    const before = Date.now();
    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: authHeaders(reader),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const { data, serverTime } = response.json<{ data: unknown[]; serverTime: string }>();
    expect(data).toEqual([]);
    expect(Date.parse(serverTime)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(serverTime)).toBeLessThanOrEqual(Date.now());
  });

  it('allows the schedule once the matching permission is held', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'schedules.write',
      'power.stop',
    ]);

    const allowed = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: authHeaders(member),
      payload: { name: 'nightly stop', cron: '0 4 * * *', timezone: 'UTC', action: 'stop' },
    });
    expect(allowed.statusCode).toBe(201);

    // …and only that one. The grant is per action, not per surface.
    const refused = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: authHeaders(member),
      payload: { name: 'nightly backup', cron: '0 5 * * *', timezone: 'UTC', action: 'backup' },
    });
    expect(refused.statusCode).toBe(403);
  });

  it('re-checks on "run now", which is the synchronous version of the same escalation', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'schedules.write',
    ]);

    // Created by the owner, who may do anything — so the collaborator does not need to be
    // able to create it in order to try to fire it.
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: authHeaders(owner),
      payload: {
        name: 'ops',
        cron: '0 4 * * *',
        timezone: 'UTC',
        action: 'command',
        payload: 'op member',
      },
    });
    expect(created.statusCode).toBe(201);
    const scheduleId = created.json().id as string;

    const run = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules/${scheduleId}/run`,
      headers: authHeaders(member),
    });
    expect(run.statusCode).toBe(403);
  });

  it('re-checks on the PATCH that would re-point a schedule at a stronger action', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, [
      'server.view',
      'schedules.read',
      'schedules.write',
      'power.stop',
    ]);

    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: authHeaders(member),
      payload: { name: 'stop', cron: '0 4 * * *', timezone: 'UTC', action: 'stop' },
    });
    expect(created.statusCode).toBe(201);

    const repointed = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}/schedules/${created.json().id as string}`,
      headers: authHeaders(member),
      payload: { action: 'command', payload: 'op member' },
    });
    expect(repointed.statusCode).toBe(403);

    const row = await prisma.schedule.findUnique({ where: { id: created.json().id as string } });
    expect(row?.action).toBe('stop');
  });

  it('refuses a key that lacks the action scope even when the account holds the permission', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    // The owner may do anything; the credential may not.
    const token = await issueKey(owner.id, ['server.view', 'schedules.read', 'schedules.write']);

    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/schedules`,
      headers: apiKeyHeaders(token),
      payload: {
        name: 'via key',
        cron: '0 4 * * *',
        timezone: 'UTC',
        action: 'command',
        payload: 'op agent',
      },
    });
    expect(response.statusCode).toBe(403);
  });
});

describe('player privacy and access revisions', () => {
  it.each(['', '/whitelist', '/bans'])(
    'requires the player grant for GET players%s for members and keys',
    async (suffix) => {
      const owner = await createTestUser('owner');
      const serverId = await createServer(owner);
      const viewer = await addCollaborator(serverId, ['server.view']);
      const reader = await addCollaborator(serverId, ['server.view', 'players.read']);
      const read = (headers: Record<string, string>) =>
        app.inject({
          method: 'GET',
          url: `${BASE}/servers/${serverId}/players${suffix}`,
          headers,
        });
      const serverView = await issueKey(owner.id, ['server.view']);
      const playerKey = await issueKey(owner.id, ['players.read']);
      const ungranted = await issueKey(viewer.id, ['players.read']);
      for (const headers of [
        authHeaders(viewer),
        apiKeyHeaders(serverView),
        apiKeyHeaders(ungranted),
      ]) {
        const result = await read(headers);
        expect(result.statusCode).toBe(403);
        expect(result.body).not.toMatch(/banReason|whitelistEnabled|"ips"/);
      }
      for (const headers of [authHeaders(owner), authHeaders(reader), apiKeyHeaders(playerKey)]) {
        const result = await read(headers);
        expect(result.statusCode).toBe(200);
        expect(result.headers['cache-control']).toContain('no-store');
      }
    },
  );

  it('keeps health available for viewers without granting player operations', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, ['server.view', 'players.read']);
    const url = `${BASE}/servers/${serverId}/players`;
    const read = await app.inject({
      method: 'GET',
      url: url + '/health',
      headers: apiKeyHeaders(await issueKey(owner.id, ['server.view'])),
    });
    expect(read.statusCode).toBe(200);
    expect(read.body).not.toContain('"players"');
    const denied = await app.inject({
      method: 'PUT',
      url: url + '/whitelist',
      payload: { enabled: true },
      headers: authHeaders(member),
    });
    expect(denied.statusCode).toBe(403);
  });

  it('compares grants as sets and rejects a stale edit without granting access or auditing a change', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, ['console.read', 'server.view']);
    const row = await prisma.serverSubuser.findUniqueOrThrow({
      where: { serverId_userId: { serverId, userId: member.id } },
    });
    const edit = (permissions: string[], expectedPermissions?: string[]) =>
      app.inject({
        method: 'PATCH',
        url: `${BASE}/servers/${serverId}/subusers/${row.id}`,
        headers: authHeaders(owner),
        payload: { permissions, expectedPermissions },
      });
    const first = await edit(['server.view'], ['server.view', 'console.read']);
    expect(first.statusCode).toBe(200);
    const old = await edit(['server.view', 'backups.read'], ['console.read', 'server.view']);
    expect(old.statusCode).toBe(409);
    expect(
      (await prisma.serverSubuser.findUniqueOrThrow({ where: { id: row.id } })).permissions,
    ).toBe('["server.view"]');
    expect(await prisma.auditLog.count({ where: { action: 'server.subuser_updated' } })).toBe(1);
    // Older clients still supply the complete new set without an expectation.
    expect((await edit(['server.view', 'players.read'])).statusCode).toBe(200);
  });

  it('accepts at most one simultaneous change from the same grants', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    await addCollaborator(serverId, ['server.view']);
    const row = await prisma.serverSubuser.findFirstOrThrow({ where: { serverId } });
    const results = await Promise.all(
      ['files.read', 'backups.read'].map((permission) =>
        app.inject({
          method: 'PATCH',
          url: `${BASE}/servers/${serverId}/subusers/${row.id}`,
          headers: authHeaders(owner),
          payload: {
            permissions: ['server.view', permission],
            expectedPermissions: ['server.view'],
          },
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await prisma.auditLog.count({ where: { action: 'server.subuser_updated' } })).toBe(1);
  });

  it('keeps an unknown stored grant intact until explicitly revoked', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    await addCollaborator(serverId, ['server.view', 'future.access']);
    const row = await prisma.serverSubuser.findFirstOrThrow({ where: { serverId } });
    const url = `${BASE}/servers/${serverId}/subusers/${row.id}`;
    const headers = authHeaders(owner);
    for (const expectedPermissions of [undefined, ['server.view']]) {
      const result = await app.inject({
        method: 'PATCH',
        url,
        headers,
        payload: { permissions: ['server.view', 'backups.read'], expectedPermissions },
      });
      expect(result.statusCode).toBe(409);
    }
    expect(
      (await prisma.serverSubuser.findUniqueOrThrow({ where: { id: row.id } })).permissions,
    ).toBe(row.permissions);
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
  });
});

describe('who may rewrite a server access list', () => {
  /**
   * `server.update` was meant to be "change the memory limit". Because the four subuser
   * routes hung off it, it was also "grant yourself `server.delete`" — the collaborator
   * simply PATCHed their own row.
   */
  it('refuses a collaborator with server.update, including on their own row', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, ['server.view', 'server.update']);

    const row = await prisma.serverSubuser.findFirstOrThrow({
      where: { serverId, userId: member.id },
    });

    const selfEscalate = await app.inject({
      method: 'PATCH',
      url: `${BASE}/servers/${serverId}/subusers/${row.id}`,
      headers: authHeaders(member),
      payload: { permissions: ['server.view', 'server.update', 'server.delete', 'power.stop'] },
    });
    expect(selfEscalate.statusCode).toBe(403);

    const stored = await prisma.serverSubuser.findUniqueOrThrow({ where: { id: row.id } });
    expect(JSON.parse(stored.permissions)).toEqual(['server.view', 'server.update']);
  });

  it('refuses the list, the invite and the removal to the same collaborator', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, ['server.view', 'server.update']);
    const row = await prisma.serverSubuser.findFirstOrThrow({
      where: { serverId, userId: member.id },
    });

    const list = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}/subusers`,
      headers: authHeaders(member),
    });
    expect(list.statusCode).toBe(403);

    const invite = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/subusers`,
      headers: authHeaders(member),
      payload: { email: 'nobody@example.test', permissions: ['server.view'] },
    });
    expect(invite.statusCode).toBe(403);

    const remove = await app.inject({
      method: 'DELETE',
      url: `${BASE}/servers/${serverId}/subusers/${row.id}`,
      headers: authHeaders(member),
    });
    expect(remove.statusCode).toBe(403);
    expect(await prisma.serverSubuser.count({ where: { serverId } })).toBe(1);
  });

  it('still lets the owner and an admin manage collaborators', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const guest = await createTestUser('member');

    const invited = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${serverId}/subusers`,
      headers: authHeaders(owner),
      payload: { email: guest.email, permissions: ['server.view'] },
    });
    expect(invited.statusCode).toBe(201);

    const admin = await createTestUser('admin');
    const listed = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}/subusers`,
      headers: authHeaders(admin),
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(1);
  });

  it('refuses a scoped key: no scope names "may rewrite who can reach this server"', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const token = await issueKey(owner.id, ['server.view', 'server.update']);

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}/subusers`,
      headers: apiKeyHeaders(token),
    });
    expect(response.statusCode).toBe(403);
  });

  it('answers 404, not 403, to someone with no relationship to the server', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const stranger = await createTestUser('member');

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}/subusers`,
      headers: authHeaders(stranger),
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('the account surface refuses a restricted key', () => {
  /**
   * `requireInteractiveSession` covered `/password`, `/totp/*` and key creation, but it was
   * applied handler by handler and `PATCH /me` was missed. Login is by email, so a
   * `server.view`-only key could lock the owner out of their own installation.
   */
  it('will not let a read-only key change the account email', async () => {
    const owner = await createTestUser('owner');
    const token = await issueKey(owner.id, ['server.view']);

    const response = await app.inject({
      method: 'PATCH',
      url: `${BASE}/auth/me`,
      headers: apiKeyHeaders(token),
      payload: { email: 'attacker@evil.test' },
    });
    expect(response.statusCode).toBe(403);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect(row.email).toBe(owner.email);
  });

  it('will not let a read-only key change the display name, read /me, or enumerate keys', async () => {
    const owner = await createTestUser('owner');
    const token = await issueKey(owner.id, ['server.view']);

    for (const [method, url, payload] of [
      ['PATCH', `${BASE}/auth/me`, { displayName: 'pwned-by-readonly-key' }],
      ['GET', `${BASE}/auth/me`, undefined],
      ['GET', `${BASE}/auth/keys`, undefined],
      ['POST', `${BASE}/auth/keys`, { name: 'a key minted by a key' }],
      ['POST', `${BASE}/auth/totp/setup`, undefined],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: apiKeyHeaders(token),
        ...(payload ? { payload } : {}),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('still lets an unrestricted key read the profile, and a session do everything', async () => {
    const owner = await createTestUser('owner');
    const unrestricted = await issueKey(owner.id, []);

    const viaKey = await app.inject({
      method: 'GET',
      url: `${BASE}/auth/me`,
      headers: apiKeyHeaders(unrestricted),
    });
    expect(viaKey.statusCode).toBe(200);

    const viaSession = await app.inject({
      method: 'PATCH',
      url: `${BASE}/auth/me`,
      headers: authHeaders(owner),
      payload: { displayName: 'Renamed By Their Own Session' },
    });
    expect(viaSession.statusCode).toBe(200);
    expect(viaSession.json().displayName).toBe('Renamed By Their Own Session');
  });

  it('keeps credential changes on a password session even for an unrestricted key', async () => {
    const owner = await createTestUser('owner');
    const unrestricted = await issueKey(owner.id, []);

    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/auth/password`,
      headers: apiKeyHeaders(unrestricted),
      payload: { currentPassword: owner.password, newPassword: 'Another-password-1!' },
    });
    expect(response.statusCode).toBe(403);
  });
});

describe('what the audit log is allowed to remember', () => {
  it('does not store a console command verbatim', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    // The server is `provisioning`, so the command is refused — but the route records the
    // audit entry only on success, so drive the redaction through the service the route
    // uses instead of depending on a running container.
    const { redactCommand } = await import('../../lib/redact.js');
    expect(redactCommand('rcon-password hunter2')).toBe('rcon-password [redacted]');
    expect(redactCommand('luckperms user bob setpassword hunter2')).toBe(
      'luckperms user bob setpassword [redacted]',
    );
    expect(redactCommand('login --password=hunter2')).toBe('login --password=[redacted]');
    expect(redactCommand('env RCON_PASSWORD=hunter2')).toBe('env RCON_PASSWORD=[redacted]');
    // The verb and its ordinary arguments survive: an operator reading the log still needs
    // to know that someone ran `op` and on whom.
    expect(redactCommand('op steve')).toBe('op steve');
    expect(redactCommand('say  hello   world')).toBe('say  hello   world');

    expect(serverId).toBeTruthy();
  });
});

describe('a server says what the caller may do to it', () => {
  /**
   * The client used to guess, and guessed generously.
   *
   * Nothing in the server document said what the reader was allowed to do, so screens
   * defaulted to offering everything and let the API refuse: the mod sheet showed an Add
   * button to a collaborator holding `ai.use` but not `files.write`, and pressing it
   * returned a 403 with no way to have known. `permissions` is what lets a screen tell
   * "you cannot" from "not right now" — so it has to be the caller's real set, not the
   * server's.
   */
  it('reports a collaborator’s own grant, not the owner’s', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const member = await addCollaborator(serverId, ['server.view', 'ai.use']);

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(member),
    });

    expect(response.statusCode, response.body).toBe(200);
    const permissions = response.json().permissions as string[];
    expect(permissions).toEqual(expect.arrayContaining(['server.view', 'ai.use']));
    // The exact grant that made the Add button a lie.
    expect(permissions).not.toContain('files.write');
    expect(permissions).not.toContain('server.delete');
  });

  it('gives the owner the whole vocabulary', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(owner),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().permissions).toEqual(expect.arrayContaining([...SERVER_PERMISSIONS]));
  });

  /**
   * A key scoped narrower than its account must report the narrower set. Reporting the
   * account's permissions would have a client plan against something the very next request
   * refuses — which is the same fault as the Add button, one layer down.
   */
  it('narrows to the scopes of the key that asked', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const token = await issueKey(owner.id, ['server.view']);

    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: apiKeyHeaders(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().permissions).toEqual(['server.view']);
  });
});

describe('manual scheduler dispatch', () => {
  afterEach(async () => {
    await scheduler.drainScheduleRuns();
    vi.restoreAllMocks();
  });

  async function fixture() {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const url = `${BASE}/servers/${serverId}/schedules`;
    const add = async (action: string) => {
      const result = await app.inject({
        method: 'POST',
        url,
        headers: authHeaders(owner),
        payload: { name: 'Nightly', cron: '0 4 * * *', action, onlyWhenOnline: false },
      });
      expect(result.statusCode).toBe(201);
      return result.json<{ id: string }>().id;
    };
    const run = (id: string) =>
      app.inject({ method: 'POST', url: `${url}/${id}/run`, headers: authHeaders(owner) });
    const read = (id: string) =>
      app.inject({ method: 'GET', url: url + '/' + id, headers: authHeaders(owner) });
    const edit = (id: string, action: string) =>
      app.inject({
        method: 'PATCH',
        url: url + '/' + id,
        headers: authHeaders(owner),
        payload: { action },
      });
    const list = () => app.inject({ method: 'GET', url, headers: authHeaders(owner) });
    return { add, run, read, edit, list, url, owner, serverId };
  }

  it('keeps old command schedules manageable on a read-only console without allowing new commands', async () => {
    const owner = await createTestUser('owner');
    const serverId = await createServer(owner);
    const base = BASE + '/servers/' + serverId;
    const url = base + '/schedules';
    const headers = authHeaders(owner);
    const add = () =>
      app.inject({
        method: 'POST',
        url,
        headers,
        payload: { name: 'Broadcast', cron: '0 4 * * *', action: 'command', payload: 'say hello' },
      });
    const first = await add();
    const second = await add();
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const item = url + '/' + first.json<{ id: string }>().id;
    const other = url + '/' + second.json<{ id: string }>().id;
    await prisma.server.update({
      where: { id: serverId },
      data: { blueprintKey: 'project-zomboid', status: 'running' },
    });
    const writer = await addCollaborator(serverId, ['server.view', 'schedules.write']);
    const editor = await addCollaborator(serverId, [
      'server.view',
      'schedules.write',
      'console.write',
    ]);
    const patch = (payload: Record<string, unknown>, user = owner) =>
      app.inject({ method: 'PATCH', url: item, headers: authHeaders(user), payload });
    const send = await app.inject({
      method: 'POST',
      url: base + '/command',
      headers,
      payload: { command: 'say hello' },
    });
    expect(send.statusCode).toBe(409);
    expect(send.body).toContain('read-only');
    const denied = await app.inject({
      method: 'POST',
      url: base + '/command',
      headers: authHeaders(writer),
      payload: { command: 'say hello' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain('read-only');
    // Existing timers bypass the REST guard. The dispatcher must leave a
    // specific, public reason without reporting a successful delivery.
    await scheduler.runScheduleNow(second.json<{ id: string }>().id);
    await scheduler.drainScheduleRuns();
    const skipped = await app.inject({ method: 'GET', url: other, headers });
    expect(skipped.json()).toMatchObject({
      lastRunStatus: 'skipped',
      lastRunError: expect.stringContaining('read-only'),
    });
    expect((await add()).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: item + '/run', headers })).statusCode).toBe(
      409,
    );
    expect((await patch({ enabled: false }, writer)).statusCode).toBe(403);
    expect((await patch({ enabled: false, payload: 'save' }, editor)).statusCode).toBe(409);
    const pause = await patch({ enabled: false }, editor);
    expect(pause.statusCode).toBe(200);
    expect(pause.json()).toMatchObject({ enabled: false, payload: 'say hello', lastRunAt: null });
    expect((await patch({ enabled: true })).statusCode).toBe(409);
    expect((await patch({ action: 'backup' })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'DELETE', url: other, headers: authHeaders(writer) })).statusCode,
    ).toBe(200);
  });

  it('rejects a changed schedule after the original action was authorized', async () => {
    const { add, run } = await fixture();
    const id = await add('backup');
    const dispatch = scheduler.runScheduleNow;
    vi.spyOn(scheduler, 'runScheduleNow').mockImplementationOnce(async (...args) => {
      await prisma.schedule.update({ where: { id }, data: { action: 'stop' } });
      return dispatch(...args);
    });
    expect((await run(id)).statusCode).toBe(409);
    expect((await prisma.schedule.findUniqueOrThrow({ where: { id } })).lastRunAt).toBeNull();
  });

  it('keeps the previous archive usable on a save conflict and reports a failed merge as 409', async () => {
    const { add, run, read, serverId, owner } = await fixture();
    await prisma.server.update({ where: { id: serverId }, data: { status: 'offline' } });
    const id = await add('backup');
    const headers = authHeaders(owner);
    const url = BASE + '/servers/' + serverId + '/backups';
    const snapshots = async () =>
      (await app.inject({ url, headers })).json<{ data: Backup[] }>().data;
    const trigger = async () => {
      expect((await run(id)).statusCode).toBe(202);
      await scheduler.drainScheduleRuns();
      return (await read(id)).json();
    };
    expect(await trigger()).toMatchObject({ lastRunStatus: 'success' });
    const [prior] = await snapshots();
    expect(prior).toMatchObject({ status: 'completed', automatic: true });

    // The worker fails after the request has already been admitted.
    const changed = 'Server files changed while archiving. Stop the game and retry the archive.';
    vi.spyOn(storage, 'createServerArchive')
      .mockRejectedValueOnce(new PlatterError('conflict', changed))
      .mockRejectedValueOnce(new PlatterError('conflict', changed + ' PRIVATE'));
    expect(await trigger()).toMatchObject({ lastRunStatus: 'failed', lastRunError: changed });
    expect(await snapshots()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'failed',
          checksum: null,
          sizeBytes: null,
          error: changed,
        }),
        prior,
      ]),
    );
    expect(await trigger()).toMatchObject({ lastRunStatus: 'failed', lastRunError: null });

    const archive = url + '/' + prior!.id;
    const merge = 'The server directory changed during the storage operation.';
    vi.spyOn(storage, 'restoreServerFiles').mockRejectedValueOnce(
      new PlatterError('conflict', merge),
    );
    const response = await app.inject({
      method: 'POST',
      url: archive + '/restore',
      headers,
      payload: { truncate: false },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatchObject({ code: 'conflict', message: merge });
    expect((await app.inject({ url: archive, headers })).json()).toEqual(prior);
    const verify = await app.inject({
      method: 'POST',
      url: archive + '/verify',
      payload: {},
      headers,
    });
    expect(verify.statusCode, verify.body).toBe(200);
  });

  it('reports the committed archive without writing, exposing a backup id or replaying the run', async () => {
    const { add, run, read, list } = await fixture();
    const id = await add('backup');
    const update = prisma.schedule.updateMany.bind(prisma.schedule);
    const attempts = vi.spyOn(scheduleQueries, 'updateMany').mockImplementation(async (args) => {
      if (args.data.lastRunStatus === 'success') throw new Error('Unavailable');
      return update(args);
    });
    expect((await run(id)).statusCode).toBe(202);
    await scheduler.drainScheduleRuns();
    const before = attempts.mock.calls.length;
    const get = await read(id);
    expect(get.json()).toMatchObject({
      lastRunStatus: 'success',
      lastRunError: null,
    });
    expect(get.body).not.toContain('bak_');
    expect((await list()).json()).toMatchObject({ data: [{ id, lastRunStatus: 'success' }] });
    expect(attempts).toHaveBeenCalledTimes(before);
    const row = await prisma.schedule.findUniqueOrThrow({ where: { id } });
    expect(row.lastRunStatus).toMatch(/^running-backup:bak_/);
    expect(await prisma.backup.count({ where: { serverId: row.serverId } })).toBe(1);
  });

  it('requires the exact displayed uncertain occurrence and definition before a manual repeat', async () => {
    const { add, read, list, run, url, owner } = await fixture();
    const id = await add('backup');
    const at = new Date('2026-01-01T01:00:00.000Z');
    const row = await prisma.schedule.update({
      where: { id },
      data: { lastRunAt: at, lastRunStatus: 'running:private' },
    });
    const current = await read(id);
    expect(current.body).not.toContain('private');
    expect(current.json()).toMatchObject({ lastRunStatus: 'unknown', lastRunAt: at.toISOString() });
    expect((await list()).json()).toMatchObject({ data: [{ id, lastRunStatus: 'unknown' }] });
    const { revision } = current.json<{ revision: string }>();
    const confirm = (confirmUnknownAt: string | null, token: string | null = revision) =>
      app.inject({
        method: 'POST',
        url: url + '/' + id + '/run',
        headers: {
          ...authHeaders(owner),
          ...(token ? { 'X-Platter-Schedule-Revision': token } : {}),
        },
        payload: { confirmUnknownAt },
      });
    const ordinary = await run(id);
    expect(ordinary.statusCode).toBe(409);
    expect(ordinary.body).toContain('confirmUnknownAt');
    expect((await confirm(null)).statusCode).toBe(409);
    expect((await confirm(at.toISOString(), null)).statusCode).toBe(409);
    expect((await confirm(at.toISOString(), 'b'.repeat(64))).statusCode).toBe(409);
    expect((await confirm(new Date(0).toISOString())).statusCode).toBe(409);
    expect((await confirm('not a date')).statusCode).toBe(422);
    expect(await prisma.backup.count()).toBe(0);
    expect((await confirm(at.toISOString())).statusCode).toBe(202);
    await scheduler.drainScheduleRuns();
    expect((await confirm(at.toISOString())).statusCode).toBe(409);
    expect((await read(id)).json()).toMatchObject({
      lastRunStatus: 'success',
      nextRunAt: row.nextRunAt?.toISOString(),
    });
    expect(await prisma.backup.count()).toBe(1);
  });

  it('keeps legacy interrupted rows intact and accepts explicit null for a missing timestamp', async () => {
    const { add, read, run, url, owner } = await fixture();
    const id = await add('backup');
    await prisma.schedule.update({
      where: { id },
      data: {
        lastRunStatus: 'failed',
        lastRunAt: null,
        lastRunError:
          'Run interrupted by a restart. The outcome is unknown. Check the server before retrying.',
      },
    });
    const row = (await read(id)).json<{ revision: string }>();
    expect(row).toMatchObject({ lastRunStatus: 'unknown', lastRunAt: null });
    expect((await run(id)).statusCode).toBe(409);
    expect((await prisma.schedule.findUniqueOrThrow({ where: { id } })).lastRunStatus).toBe(
      'failed',
    );
    const confirmed = await app.inject({
      method: 'POST',
      url: url + '/' + id + '/run',
      headers: { ...authHeaders(owner), 'X-Platter-Schedule-Revision': row.revision },
      payload: { confirmUnknownAt: null },
    });
    expect(confirmed.statusCode).toBe(202);
    await scheduler.drainScheduleRuns();
    expect(await prisma.backup.count()).toBe(1);
  });

  it('rechecks detached markers once if a task finished after a list read', async () => {
    const { add, list } = await fixture();
    const id = await add('backup');
    await prisma.schedule.update({
      where: { id },
      data: { lastRunStatus: 'running:old', lastRunAt: new Date() },
    });
    const find = prisma.schedule.findMany.bind(prisma.schedule);
    const reads = vi.spyOn(scheduleQueries, 'findMany').mockImplementationOnce(async (args) => {
      const stale = await find(args);
      await prisma.schedule.update({ where: { id }, data: { lastRunStatus: 'success' } });
      return stale;
    });
    expect((await list()).json()).toMatchObject({ data: [{ id, lastRunStatus: 'success' }] });
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('does not attach a late result when an action is changed and then changed back', async () => {
    const { add, run, edit, read } = await fixture();
    const id = await add('backup');
    const entered = new Deferred<void>();
    const release = new Deferred<void>();
    const archive = storage.createServerArchive;
    vi.spyOn(storage, 'createServerArchive').mockImplementationOnce(async (request) => {
      entered.resolve(undefined);
      await release.promise;
      return archive(request);
    });
    try {
      expect((await run(id)).statusCode).toBe(202);
      await withTimeout(entered.promise, 5000, 'The backup worker did not start.');
      expect((await edit(id, 'restart')).json()).toMatchObject({
        action: 'restart',
        lastRunStatus: null,
      });
      expect((await edit(id, 'backup')).json()).toMatchObject({
        action: 'backup',
        lastRunAt: null,
      });
    } finally {
      release.resolve(undefined);
      await scheduler.drainScheduleRuns();
    }
    expect((await read(id)).json()).toMatchObject({
      lastRunAt: null,
      lastRunStatus: null,
      lastRunError: null,
    });
  });

  it('accepts a manual backup asynchronously and refuses a second backup or restart before it completes', async () => {
    const { add, run, read } = await fixture();
    const backup = await add('backup');
    const next = await add('backup');
    const restart = await add('restart');
    const entered = new Deferred<void>();
    const release = new Deferred<void>();
    const archive = storage.createServerArchive;
    vi.spyOn(storage, 'createServerArchive').mockImplementationOnce(async (request) => {
      entered.resolve(undefined);
      await release.promise;
      return archive(request);
    });
    const status = async () => prisma.schedule.findUniqueOrThrow({ where: { id: backup } });
    try {
      expect((await run(backup)).statusCode).toBe(202);
      const response = await read(backup);
      expect(response.json()).toMatchObject({ lastRunStatus: 'running', lastRunError: null });
      expect(response.body).not.toContain('bak_');
      await withTimeout(entered.promise, 5000, 'The backup worker did not start.');
      expect((await run(restart)).statusCode).toBe(409);
      expect((await run(next)).statusCode).toBe(409);
      expect((await run(backup)).statusCode).toBe(409);
      expect((await status()).lastRunStatus).toMatch(/^running-backup:bak_/);
      const active = await read(backup);
      expect(active.json()).toMatchObject({ lastRunStatus: 'running' });
      expect(active.body).not.toContain('bak_');
    } finally {
      release.resolve(undefined);
      await vi.waitFor(async () => expect((await status()).lastRunStatus).toBe('success'), {
        timeout: 5000,
      });
    }
  });
});
