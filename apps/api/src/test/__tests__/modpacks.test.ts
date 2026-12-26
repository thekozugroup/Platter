import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_PREFIX, SERVER_PERMISSIONS, type ModpackDetail, type Server } from '@platter/shared';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import { generateApiKey } from '../../plugins/auth.js';
import { resetModpackCache } from '../../services/modpacks.js';
import { updateServer } from '../../services/servers.js';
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

// Real Fastify, SQLite, authorization, Rust worker and mock driver. Only the
// registry responses are fixtures. No third party software is downloaded.
const catalog = API_PREFIX + '/modpacks/modrinth';
const servers = API_PREFIX + '/servers';
const project = {
  id: 'Pack1234',
  project_type: 'modpack',
  slug: 'sky-isles',
  title: 'Sky Isles',
  server_side: 'required',
  downloads: 1200,
  icon_url: 'https://cdn.modrinth.com/data/Pack1234/icon.png',
};
function version(id: string, number: string, month: number) {
  return {
    id,
    project_id: project.id,
    name: 'Sky Isles ' + number,
    version_number: number,
    version_type: 'release',
    date_published: `2025-0${month}-01T00:00:00Z`,
    status: 'listed',
    loaders: ['fabric'],
    game_versions: ['1.21.1'],
    files: [
      {
        filename: 'Sky Isles.mrpack',
        primary: true,
        size: 501,
        url: `https://cdn.modrinth.com/data/Pack1234/versions/${id}/example.mrpack`,
      },
    ],
  };
}
const old = version('Older123', '1.0', 1);
const next = version('Newer123', '1.1', 2);
const beta = { ...version('Beta1234', '1.2', 3), version_type: 'beta' };
const incompatible = { ...version('Wrong123', '2.0', 4), loaders: ['quilt'] };
const target = { projectId: project.id, versionId: next.id, expectedVersion: old.id };
let rows: unknown;
let app: FastifyInstance;
let owner: TestUser;
let headers: Record<string, string>;
let nodeId: string;
const requests: URL[] = [];
const fetchRegistry = async (url: string) => {
  const request = new URL(url);
  requests.push(request);
  if (request.pathname.endsWith('/search')) {
    const { id, ...rest } = project;
    const hit = { ...rest, project_id: id };
    return Response.json({
      hits: [hit, { ...hit, project_id: 'Client12', server_side: 'unsupported' }],
      offset: 6,
      limit: 6,
      total_hits: 21,
    });
  }
  if (request.pathname.endsWith('/version')) return Response.json(rows);
  if (request.pathname.endsWith('/' + project.id) || request.pathname.endsWith('/' + project.slug))
    return Response.json(project);
  return new Response('missing', { status: 404 });
};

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
  headers = authHeaders(owner);
  requests.length = 0;
  rows = [incompatible, beta, old, next];
  vi.stubGlobal('fetch', fetchRegistry);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetModpackCache();
  await resetDatabase();
});

function create(overrides: Record<string, string> = {}, auth = headers) {
  return app.inject({
    method: 'POST',
    url: servers,
    headers: auth,
    payload: {
      name: 'Island',
      blueprintKey: 'minecraft-java',
      nodeId,
      startOnCreate: false,
      limits: { memoryMb: 4096 },
      variables: {
        TYPE: 'MODRINTH',
        EULA: 'true',
        MODRINTH_MODPACK: project.slug,
        MODRINTH_VERSION: old.id,
        MODRINTH_LOADER: 'fabric',
        VERSION: '1.21.1',
        RCON_PASSWORD: 'keep-private',
        ...overrides,
      },
    },
  });
}

async function configured() {
  const response = await create();
  expect(response.statusCode, response.body).toBe(201);
  const server = response.json<Server>();
  requests.length = 0;
  return server;
}
const pin = (id: string, payload: Record<string, unknown> = target, auth = headers) =>
  app.inject({ method: 'POST', url: `${servers}/${id}/modpack/version`, headers: auth, payload });
const check = (id: string, auth = headers) =>
  app.inject({ url: `${servers}/${id}/modpack/versions`, headers: auth });
const lookup = (id: string, requestedVersion: string) =>
  app.inject({ url: `${servers}/${id}/modpack/versions`, query: { requestedVersion }, headers });
async function key(scopes: readonly string[]) {
  const { token, prefix, tokenHash } = generateApiKey();
  await prisma.apiKey.create({
    data: {
      id: newId('key'),
      userId: owner.id,
      name: 'test',
      tokenHash,
      prefix,
      scopes: JSON.stringify(scopes),
    },
  });
  return apiKeyHeaders(token);
}

describe('Modrinth pack catalog', () => {
  it('authenticates and validates filters before contacting the registry', async () => {
    expect((await app.inject({ url: catalog })).statusCode).toBe(401);
    expect(
      (await app.inject({ url: catalog, headers: await key(['server.view']) })).statusCode,
    ).toBe(403);
    expect((await app.inject({ url: catalog + '?offset=5001', headers })).statusCode).toBe(422);
    expect((await app.inject({ url: catalog + '/any%20pack', headers })).statusCode).toBe(422);
    expect(requests).toHaveLength(0);
  });
  it('requests server packs only, preserves pagination and signs same-origin artwork', async () => {
    const page = await app.inject({ url: catalog + '?q=sky+islands&offset=6&limit=6', headers });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json()).toMatchObject({
      offset: 6,
      limit: 6,
      total: 21,
      hits: [{ id: project.id, iconUrl: expect.stringMatching(/^\/api\/v1\/.+sig=/) }],
    });
    const params = requests[0]?.searchParams;
    expect(params?.get('query')).toBe('sky islands');
    expect(params?.get('facets')).toContain('project_type:modpack');
    expect(params?.get('facets')).toContain('server_side:required');
    const detail = await app.inject({ url: catalog + '/' + project.slug, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      project: { id: project.id },
      current: null,
      update: null,
    });
    expect(detail.json().versions).toHaveLength(4);
    expect(detail.body).not.toContain('.mrpack');
  });
  it('finds explicit release links beyond the first two hundred builds without guessing', async () => {
    const recent = Array.from({ length: 205 }, (_, n) =>
      version('Top' + String(n).padStart(5, '0'), 'new-' + n, 3),
    );
    rows = [...recent, old];
    const url = catalog + '/' + project.id + '?requestedVersion=';
    const direct = await app.inject({ url: url + old.id, headers });
    expect(direct.statusCode, direct.body).toBe(200);
    expect(direct.json().versions).toHaveLength(200);
    expect(direct.json().versions[0].id).toBe(old.id);
    rows = [old, { ...next, version_number: old.version_number }];
    expect((await app.inject({ url: url + '1.0', headers })).statusCode).toBe(400);
    expect((await app.inject({ url: url + 'NoSuchID', headers })).statusCode).toBe(404);
  });

  it('cannot pin an ambiguous build when the image would choose an unknown target', async () => {
    rows = [{ ...old, loaders: ['forge', 'fabric'] }];
    expect((await create()).statusCode).toBe(404);
    rows = [{ ...old, game_versions: ['1.21.1', '1.21.2'] }];
    expect((await create()).statusCode).toBe(404);
    expect(await prisma.server.count()).toBe(0);
  });

  it('resolves legacy links and public release numbers to immutable IDs on creation', async () => {
    const created = await create({
      MODRINTH_MODPACK: 'https://modrinth.com/modpack/sky-isles/version/1.0?g=1.21.1',
      MODRINTH_VERSION: '',
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().variables).toMatchObject({
      TYPE: 'MODRINTH',
      MODRINTH_MODPACK: project.id,
      MODRINTH_VERSION: old.id,
      MODRINTH_LOADER: 'fabric',
      VERSION: '1.21.1',
    });
  });
  it('pins latest stable only when no exact release was selected', async () => {
    const created = await create({ MODRINTH_VERSION: '' });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().variables.MODRINTH_VERSION).toBe(next.id);
    rows = [{ ...next, version_number: old.id }];
    expect((await create()).statusCode).toBe(404);
    expect(await prisma.server.count()).toBe(1);
  });
  it('refuses conflicting links, lookalike origins, and an absent EULA agreement without a fetch', async () => {
    for (const ref of [
      'https://other-modrinth.com/modpack/sky-isles',
      'https://modrinth.com@wrong.test/modpack/sky-isles',
      'https://modrinth.com/modpack/sky-isles/version/Other123',
      'https://modrinth.com/modpack/../modpack/sky-isles',
      '../malformed',
    ]) {
      expect((await create({ MODRINTH_MODPACK: ref })).statusCode).toBe(400);
    }
    expect((await create({ EULA: 'false' })).statusCode).toBe(400);
    expect(requests).toHaveLength(0);
    expect(await prisma.server.count()).toBe(0);
  });
  it('coalesces concurrent artwork reads and skips author and gallery lookups', async () => {
    const { id } = await configured();
    const image = () => app.inject({ url: `${servers}/${id}/modpack`, headers });
    const responses = await Promise.all([image(), image(), image()]);
    for (const response of responses)
      expect(response.json().modpack).toMatchObject({ title: project.title, ref: project.id });
    expect(requests).toHaveLength(1);
  });
});

describe('Modrinth version staging', () => {
  it('reviews a rollback beyond 200 newer releases without changing the pin until confirmed', async () => {
    const { id } = await configured();
    const before = await prisma.server.findUniqueOrThrow({ where: { id } });
    const previous = {
      ...version('Prior123', '0.9+build', 1),
      date_published: '2024-12-01T00:00:00Z',
    };
    const recent = Array.from({ length: 205 }, (_, index) => ({
      ...version(`b${String(index).padStart(7, '0')}`, `1.2-beta-${index}`, 3),
      version_type: 'beta',
    }));
    rows = [previous, old, next, ...recent];
    const initial = (await check(id)).json<ModpackDetail>();
    expect(initial.versions).toHaveLength(200);
    expect(initial.versions.some((item) => item.id === previous.id)).toBe(false);
    for (const reference of [previous.id, previous.version_number]) {
      const response = await lookup(id, reference);
      expect(response.statusCode, response.body).toBe(200);
      const detail = response.json<ModpackDetail>();
      expect(detail.current?.id).toBe(old.id);
      expect(detail.update?.id).toBe(next.id);
      expect(detail.versions).toHaveLength(200);
      expect(detail.versions[0]?.id).toBe(previous.id);
      expect(detail.versions.some((item) => item.id === next.id)).toBe(true);
    }
    expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(await prisma.auditLog.count({ where: { targetId: id, action: 'server.updated' } })).toBe(
      0,
    );
    const rollback = await pin(id, { ...target, versionId: previous.id });
    expect(rollback.statusCode, rollback.body).toBe(200);
    expect(rollback.json<Server>().variables['MODRINTH_VERSION']).toBe(previous.id);
  });

  it('rejects incompatible, missing and ambiguous exact targets without substituting a release', async () => {
    const { id } = await configured();
    const before = await prisma.server.findUniqueOrThrow({ where: { id } });
    for (const invalid of ['  ', 'x'.repeat(65)]) {
      expect((await lookup(id, invalid)).statusCode).toBe(422);
    }
    expect(requests).toHaveLength(0);
    const otherGame = { ...version('MC121234', '1.1', 2), game_versions: ['1.21.2'] };
    rows = [old, next, incompatible, otherGame];
    for (const reference of [incompatible.id, otherGame.id, next.version_number]) {
      expect((await lookup(id, reference)).statusCode).toBe(400);
    }
    expect((await lookup(id, 'Absent12')).statusCode).toBe(404);
    expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });

  it('rechecks the compatible stable build and changes just the configured pin', async () => {
    const server = await configured();
    const detail = await check(server.id);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      current: { id: old.id },
      update: { id: next.id, loaders: ['fabric'], gameVersions: ['1.21.1'] },
    });
    expect(detail.json().versions).toHaveLength(3);
    const response = await pin(server.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().variables).toEqual({ ...server.variables, MODRINTH_VERSION: next.id });
    expect(response.json().status).toBe(server.status);
    expect(requests).toHaveLength(4);
    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'server.updated', targetId: server.id },
    });
    expect(JSON.parse(entry.metadata)).toMatchObject({
      projectId: project.id,
      versionId: next.id,
      previousVersion: old.id,
    });
    expect(entry.metadata).not.toContain('keep-private');
    expect((await check(server.id)).json().update).toBeNull();
    expect((await pin(server.id)).statusCode).toBe(409);
    expect((await pin(server.id, { ...target, expectedVersion: next.id })).statusCode).toBe(409);
    const rollback = await pin(server.id, {
      ...target,
      expectedVersion: next.id,
      versionId: old.id,
    });
    expect(rollback.statusCode, rollback.body).toBe(200);
    expect(rollback.json().variables.MODRINTH_VERSION).toBe(old.id);
  });
  it('requires browser authentication, even with full API key scopes', async () => {
    const { id } = await configured();
    const full = await key([...SERVER_PERMISSIONS, 'server.create']);
    expect((await create({}, full)).statusCode).toBe(403);
    expect((await pin(id, target, full)).statusCode).toBe(403);
    expect(requests).toHaveLength(0);
  });
  it('checks caller grants on both settings and server files', async () => {
    const { id } = await configured();
    const member = await createTestUser('member');
    const auth = authHeaders(member);
    expect((await check(id, auth)).statusCode).toBe(404);
    const sub = await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId: id,
        userId: member.id,
        permissions: JSON.stringify(['server.view', 'server.update']),
      },
    });
    expect((await pin(id, target, auth)).statusCode).toBe(403);
    expect(requests).toHaveLength(0);
    expect((await check(id, auth)).statusCode).toBe(200);
    await prisma.serverSubuser.update({
      where: { id: sub.id },
      data: { permissions: JSON.stringify(['server.view', 'server.update', 'files.write']) },
    });
    const response = await pin(id, target, auth);
    expect(response.statusCode, response.body).toBe(200);
  });
  it('cannot move to another game, loader or pack, or bypass checks by patching settings', async () => {
    const { id } = await configured();
    expect((await pin(id, { ...target, gameVersion: '1.21.2' })).statusCode).toBe(400);
    expect((await pin(id, { ...target, loader: 'forge' })).statusCode).toBe(400);
    expect((await pin(id, { ...target, force: true })).statusCode).toBe(422);
    const patch = await app.inject({
      method: 'PATCH',
      url: `${servers}/${id}`,
      headers,
      payload: { variables: { MODRINTH_VERSION: next.id } },
    });
    expect(patch.statusCode, patch.body).toBe(403);
    expect(requests).toHaveLength(0);
    expect((await pin(id, { ...target, versionId: incompatible.id })).statusCode).toBe(400);
    expect((await pin(id, { ...target, projectId: 'Other123' })).statusCode).toBe(409);
    expect((await check(id)).json().current.id).toBe(old.id);
  });
  it('returns a conflict before any upstream call while the server is running or suspended', async () => {
    const { id } = await configured();
    for (const data of [{ status: 'running' }, { status: 'offline', suspended: true }]) {
      await prisma.server.update({ where: { id }, data });
      expect((await pin(id)).statusCode).toBe(409);
    }
    expect(requests).toHaveLength(0);
  });
  it('refuses changed or missing upstream data without changing the server', async () => {
    const { id } = await configured();
    rows = [old];
    expect((await pin(id)).statusCode).toBe(404);
    rows = [old, { ...next, project_id: 'Other123' }];
    expect((await pin(id)).statusCode).toBe(409);
    rows = { invalid: 'changed format' };
    const broken = await pin(id);
    expect(broken.statusCode, broken.body).toBe(503);
    expect(broken.body).not.toContain('changed format');
    const saved = await prisma.server.findUniqueOrThrow({ where: { id } });
    expect(JSON.parse(saved.variables).MODRINTH_VERSION).toBe(old.id);
  });
  it('never substitutes client metadata for an incomplete legacy pin withdrawn after review', async () => {
    const { id, variables } = await configured();
    const legacy = { ...variables, VERSION: 'LATEST', MODRINTH_LOADER: '' };
    await prisma.server.update({ where: { id }, data: { variables: JSON.stringify(legacy) } });
    expect((await check(id)).json()).toMatchObject({ update: { id: next.id } });

    rows = [next];
    const response = await pin(id, { ...target, gameVersion: '1.21.1', loader: 'fabric' });
    expect(response.statusCode, response.body).toBe(400);
    expect((await check(id)).json().versions).toEqual([]);
    const stored = await prisma.server.findUniqueOrThrow({ where: { id } });
    expect(JSON.parse(stored.variables)).toEqual(legacy);

    // When the original build is available, it provides the missing constraints.
    rows = [old, next];
    const stale = await pin(id, { ...target, gameVersion: '1.21.2', loader: 'fabric' });
    expect(stale.statusCode, stale.body).toBe(409);
    const valid = await pin(id, { ...target, gameVersion: '1.21.1', loader: 'fabric' });
    expect(valid.statusCode, valid.body).toBe(200);
  });

  it('validates the Java heap against the resulting memory limit, including combined edits', async () => {
    for (const MEMORY of ['4096', '0M', '4G']) {
      const invalid = await create({ MEMORY });
      expect(invalid.statusCode, invalid.body).toBe(422);
      expect(invalid.json().error.details['variables.MEMORY'][0]).toMatch(/Java heap/);
    }
    const created = await create({ MEMORY: '3G' });
    expect(created.statusCode, created.body).toBe(201);
    const url = servers + '/' + created.json().id;
    const patch = (payload: object) => app.inject({ method: 'PATCH', url, headers, payload });
    const reduced = await patch({ limits: { memoryMb: 3072 } });
    expect(reduced.statusCode, reduced.body).toBe(422);
    expect(reduced.json().error.details['limits.memoryMb'][0]).toMatch(/below/);
    const both = await patch({ limits: { memoryMb: 2048 }, variables: { MEMORY: '2G' } });
    expect(both.statusCode, both.body).toBe(422);
    expect(both.json().error.details['variables.MEMORY'][0]).toMatch(/below/);
    const valid = await patch({ limits: { memoryMb: 2048 }, variables: { MEMORY: '1536m' } });
    expect(valid.statusCode, valid.body).toBe(200);
    expect(valid.json()).toMatchObject({
      limits: { memoryMb: 2048 },
      variables: { MEMORY: '1536m' },
    });
    const cleared = await patch({ variables: { MEMORY: '' } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().variables.MEMORY).toBeUndefined();
  });

  it('does not combine a stale heap edit with a concurrent limit reduction', async () => {
    const { id } = await configured();
    const before = await prisma.server.findUniqueOrThrow({ where: { id } });
    await updateServer(before, { limits: { memoryMb: 2048 } }, SERVER_PERMISSIONS, app.log);
    await expect(
      updateServer(before, { variables: { MEMORY: '3G' } }, SERVER_PERMISSIONS, app.log),
    ).rejects.toMatchObject({ code: 'conflict' });
    const after = await prisma.server.findUniqueOrThrow({ where: { id } });
    await updateServer(after, { variables: { MEMORY: '1G' } }, SERVER_PERMISSIONS, app.log);
    await expect(
      updateServer(after, { limits: { memoryMb: 1024 } }, SERVER_PERMISSIONS, app.log),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('preserves a legacy Java byte count on unrelated updates and pack changes', async () => {
    const { id, variables } = await configured();
    const MEMORY = '2147483648';
    await prisma.server.update({
      where: { id },
      data: { variables: JSON.stringify({ ...variables, MEMORY }) },
    });
    const patch = (payload: object) =>
      app.inject({ method: 'PATCH', url: servers + '/' + id, headers, payload });
    const edited = await patch({ variables: { MOTD: 'Updated', MEMORY }, limits: { cpuCores: 2 } });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().variables.MEMORY).toBe(MEMORY);
    expect((await patch({ limits: { memoryMb: 2048 } })).statusCode).toBe(422);
    expect((await patch({ variables: { MEMORY: '1073741824' } })).statusCode).toBe(422);
    const updated = await pin(id);
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().variables).toMatchObject({ MEMORY, MODRINTH_VERSION: next.id });
  });

  it('adopts an old unpinned server without inventing an installed version', async () => {
    const { id, variables } = await configured();
    await prisma.server.update({
      where: { id },
      data: {
        variables: JSON.stringify({
          ...variables,
          MODRINTH_VERSION: '',
          MODRINTH_MODPACK: project.slug,
        }),
      },
    });
    expect((await check(id)).json()).toMatchObject({ current: null, update: null });
    const adopted = await pin(id, { ...target, expectedVersion: null });
    expect(adopted.statusCode, adopted.body).toBe(200);
    expect(adopted.json().variables).toMatchObject({
      MODRINTH_MODPACK: project.id,
      MODRINTH_VERSION: next.id,
    });
  });
});
