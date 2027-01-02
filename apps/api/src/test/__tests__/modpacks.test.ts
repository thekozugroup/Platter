import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serverDataDir } from '../../lib/paths.js';
import { storedZip } from '../../../../../scripts/fixtures/stored-zip.mjs';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_PREFIX,
  modpackUpdateBatchResponseSchema,
  modpackWatchSchema,
  SERVER_PERMISSIONS,
  type ModpackDetail,
  type ModpackFileCheck,
  type Server,
} from '@platter/shared';
import { getDriver } from '../../orchestration/registry.js';
import { attemptedPack, PackStartup, readyPack } from '../../services/modpack-boot.js';
import { prisma } from '../../db.js';
import { Deferred } from '../../lib/async.js';
import { newId } from '../../lib/ids.js';
import { generateApiKey } from '../../plugins/auth.js';
import { invalidatePackSummaries } from '../../services/pack-summaries.js';
import { resetModpackCache } from '../../services/modpacks.js';
import { withModrinthCatalog } from '../../mods/modrinth.js';
import {
  cachedModpackWatches,
  listWatchBadges,
  setWatch,
  watchSummary,
} from '../../services/modpack-watch.js';
import {
  checkDueModpacks,
  startModpackChecks,
  stopModpackChecks,
} from '../../services/modpack-watch-scheduler.js';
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
        url: `https://cdn.modrinth.com/data/Pack1234/versions/${id}/Sky%20Isles.mrpack`,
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
let pinClient = 0;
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
  pinClient++;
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
  invalidatePackSummaries(project.slug, project.id);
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
  app.inject({
    method: 'POST',
    url: `${servers}/${id}/modpack/version`,
    headers: auth,
    payload,
    // Fastify retains rate-limit buckets across database fixture resets.
    remoteAddress: `2001:db8::${pinClient.toString(16)}`,
  });
const summary = (id: string, auth = headers) =>
  app.inject({ url: `${servers}/${id}/modpack/update`, headers: auth });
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

describe('Modrinth release notes', () => {
  it('reports skipped stable releases on request without fetching another resource', async () => {
    const { id } = await configured();
    const jump = version('Lately23', '1.3', 4);
    const reminder = 'Move your items before updating.';
    const url = servers + '/' + id + '/modpack/versions';
    rows = [
      { ...jump, changelog: 'New building set.' },
      { ...beta, changelog: null },
      { ...next, changelog: reminder },
      { ...incompatible, changelog: 'For a different loader.' },
      old,
    ];
    const result = await app.inject({
      url,
      headers,
      query: { includeReleaseNotes: 'true', requestedVersion: jump.id },
    });
    expect(result.statusCode, result.body).toBe(200);
    const detail = result.json<ModpackDetail>();
    expect(requests).toHaveLength(2);
    expect(detail.releaseNotes?.map(({ id }) => id)).toEqual(detail.versions.map(({ id }) => id));
    expect(detail.releaseNotes).toEqual([
      { id: jump.id, text: 'New building set.', truncated: false, intervening: 1 },
      { id: beta.id, text: null, truncated: false, intervening: 1 },
      { id: next.id, text: reminder, truncated: false, intervening: 0 },
      { id: old.id, text: null, truncated: false, intervening: null },
    ]);
    expect(detail.current?.id).toBe(old.id);
    expect(detail.update?.id).toBe(jump.id);
    expect(result.body).not.toContain('different loader');
    expect(result.body).not.toContain('keep-private');
    const compact = [
      await check(id),
      await app.inject({ url, headers, query: { includeReleaseNotes: 'false' } }),
      await summary(id),
      await app.inject({ url: catalog + '/' + project.id, headers }),
    ];
    for (const reply of compact) {
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.body).not.toContain('releaseNotes');
      expect(reply.body).not.toContain(reminder);
    }
  });

  it('authorizes notes on the server and validates the flag before reading any project', async () => {
    const { id } = await configured();
    const url = servers + '/' + id + '/modpack/versions';
    const read = (headers: Record<string, string>, includeReleaseNotes = 'true') =>
      app.inject({ url, headers, query: { includeReleaseNotes } });
    expect((await read(headers, 'maybe')).statusCode).toBe(422);
    expect((await read(await key(['console.read']))).statusCode).toBe(403);
    expect((await read(authHeaders(await createTestUser('member')))).statusCode).toBe(404);
    expect(requests).toHaveLength(0);
    rows = [
      { ...old, changelog: 'Release notes.' },
      { ...next, changelog: 'À'.repeat(4096) },
    ];
    const reply = await read(await key(['server.view']));
    expect(reply.statusCode, reply.body).toBe(200);
    const note = reply.json<ModpackDetail>().releaseNotes?.[0];
    expect(note).toMatchObject({ id: next.id, truncated: true, intervening: 0 });
    expect(Buffer.byteLength(note?.text ?? '')).toBeGreaterThan(0);
    expect(Buffer.byteLength(note?.text ?? '')).toBeLessThanOrEqual(4096);
    expect(note?.text).not.toContain('�');
    expect(requests).toHaveLength(2);
  });

  it('counts omitted history beyond the choice limit and handles an exact rollback', async () => {
    const { id } = await configured();
    const more = Array.from({ length: 210 }, (_, index) => ({
      ...version('Test' + String(index).padStart(4, '0'), '2.' + index, 2),
      date_published: new Date(Date.UTC(2025, 2, index + 1)).toISOString(),
      changelog: 'Update ' + index,
    }));
    rows = [old, next, ...more];
    const newest = more.at(-1)!;
    const read = (requestedVersion: string) =>
      app.inject({
        url: servers + '/' + id + '/modpack/versions',
        headers,
        query: { includeReleaseNotes: 'true', requestedVersion },
      });
    const history = await read(newest.id);
    expect(history.statusCode, history.body.slice(0, 240)).toBe(200);
    const detail = history.json<ModpackDetail>();
    expect(detail.versions).toHaveLength(200);
    expect(detail.releaseNotes).toHaveLength(200);
    expect(detail.releaseNotes?.[0]).toMatchObject({
      id: newest.id,
      text: 'Update 209',
      intervening: 210,
    });
    expect((await pin(id, { ...target, versionId: newest.id })).statusCode).toBe(200);
    const rollback = await read(old.id);
    expect(rollback.statusCode).toBe(200);
    expect(rollback.json<ModpackDetail>().releaseNotes?.[0]).toMatchObject({
      id: old.id,
      intervening: null,
    });
  });
});

describe('grouped Modrinth updates', () => {
  const batch = (serverIds: string[], auth = headers) =>
    app.inject({
      method: 'POST',
      url: API_PREFIX + '/modpacks/updates',
      headers: auth,
      payload: { serverIds },
    });
  async function group(overrides: Record<string, string>[]) {
    const { id } = await configured();
    const base = await prisma.server.findUniqueOrThrow({ where: { id } });
    const settings: Record<string, string> = JSON.parse(base.variables);
    const clones = overrides.map((extra) => ({
      ...base,
      id: newId('srv'),
      variables: JSON.stringify({ ...settings, ...extra }),
    }));
    await prisma.server.createMany({ data: clones });
    return [base, ...clones];
  }

  it('compares 24 distinct pins in request order with one metadata pair and refreshes the next pass', async () => {
    const choices = Array.from({ length: 23 }, (_, i) =>
      version('Build' + String(i).padStart(3, '0'), '0.' + i, 1),
    );
    const page = await group(choices.map((item) => ({ MODRINTH_VERSION: item.id })));
    const ids = page.map((server) => server.id).reverse();
    const list = await app.inject({ url: servers, query: { perPage: 24 }, headers });
    expect(list.statusCode).toBe(200);
    const { data } = list.json<{ data: Array<{ modpackGroup?: number }> }>();
    expect(data).toHaveLength(24);
    expect(data.every((server) => server.modpackGroup === 0)).toBe(true);
    expect(list.body).not.toMatch(/Pack1234|Older123|Sky Isles|keep-private|MODRINTH_VERSION/);
    expect(requests).toHaveLength(0);
    for (const update of [next, null]) {
      rows = [old, ...choices, ...(update ? [update] : [])];
      requests.length = 0;
      const response = await batch(ids);
      expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toMatch(
        /keep-private|RCON_PASSWORD|MODRINTH_VERSION|gameVersions|\\.mrpack/,
      );
      const { results } = modpackUpdateBatchResponseSchema.parse(response.json());
      expect(results).toHaveLength(24);
      expect(results).toMatchObject(
        [old, ...choices].reverse().map((release, i) => ({
          serverId: ids[i],
          status: 'ok',
          summary: {
            project: { id: project.id, title: project.title },
            current: { id: release.id },
            update: update && { id: update.id },
          },
        })),
      );
      expect(requests.map(({ pathname, search }) => pathname + search).sort()).toEqual([
        '/v2/project/Pack1234',
        '/v2/project/Pack1234/version',
      ]);
    }
  });

  it('keeps unknown, incompatible, missing and inaccessible entries separate from successful results', async () => {
    const page = await group([
      { MODRINTH_VERSION: 'Gone1234' },
      { MODRINTH_VERSION: incompatible.id },
      { MODRINTH_VERSION: next.id },
      { MODRINTH_VERSION: '1.0' },
    ]);
    const member = await createTestUser('member');
    await prisma.serverSubuser.createMany({
      data: page.map((s, i) => ({
        id: newId('sub'),
        serverId: s.id,
        userId: member.id,
        permissions: JSON.stringify([i === 3 ? 'console.read' : 'server.view']),
      })),
    });
    const response = await batch([...page.map((s) => s.id), newId('srv')], authHeaders(member));
    expect(response.statusCode).toBe(200);
    expect(response.json().results).toMatchObject([
      { status: 'ok', summary: { current: { id: old.id }, update: { id: next.id } } },
      { status: 'unknown', summary: { current: null, update: null } },
      { status: 'incompatible', summary: null },
      { status: 'unavailable', summary: null },
      { status: 'ok', summary: { current: { id: old.id } } },
      { status: 'unavailable', summary: null },
    ]);
    expect(requests).toHaveLength(2);
  });

  it('rejects invalid groups, mixed projects and missing scope before contacting the registry', async () => {
    const ids = (await group([{ MODRINTH_MODPACK: 'Other123' }])).map((row) => row.id);
    for (const list of [
      [],
      [ids[0]!],
      [ids[0]!, ids[0]!],
      Array.from({ length: 25 }, () => newId('srv')),
    ]) {
      expect((await batch(list)).statusCode).toBe(422);
    }
    expect((await batch(ids)).statusCode).toBe(409);
    expect((await batch(ids, await key(['console.read']))).statusCode).toBe(403);
    const denied = await batch(ids, authHeaders(await createTestUser('member')));
    expect(denied.json()).toEqual({
      results: ids.map((serverId) => ({ serverId, status: 'unavailable', summary: null })),
    });
    expect(requests).toHaveLength(0);
  });

  it.each(['key', 'session', 'grant', 'pin'])(
    'withholds stale results when a %s changes during a grouped check',
    async (change) => {
      const page = await group([{ MODRINTH_VERSION: next.id }]);
      const ids = page.map((row) => row.id);
      const member = await createTestUser('member');
      await prisma.serverSubuser.createMany({
        data: ids.map((serverId) => ({
          id: newId('sub'),
          serverId,
          userId: member.id,
          permissions: '["server.view"]',
        })),
      });
      const auth = change === 'key' ? await key(['server.view']) : authHeaders(member);
      vi.stubGlobal('fetch', async (url: string) => {
        const reply = await fetchRegistry(url);
        if (url.endsWith('/version')) {
          switch (change) {
            case 'key':
              await prisma.apiKey.deleteMany({ where: { userId: owner.id } });
              break;
            case 'session':
              await prisma.session.updateMany({
                where: { userId: member.id },
                data: { revokedAt: new Date() },
              });
              break;
            case 'grant':
              await prisma.serverSubuser.deleteMany({
                where: { serverId: ids[0]!, userId: member.id },
              });
              break;
            case 'pin':
              await prisma.server.update({
                where: { id: ids[0]! },
                data: { variables: page[1]!.variables },
              });
              break;
          }
        }
        return reply;
      });
      const response = await batch(ids, auth);
      expect(requests).toHaveLength(2);
      expect(response.body).not.toContain(old.id);
      if (change === 'key' || change === 'session') {
        expect(response.statusCode).toBe(401);
        expect(response.body).not.toContain(project.title);
      } else {
        expect(response.json().results).toMatchObject([
          { status: 'unavailable', summary: null },
          { status: 'ok', summary: { current: { id: next.id }, update: null } },
        ]);
      }
    },
  );
});

describe('Modrinth update summaries', () => {
  it('lists a local provider hint without contacting Modrinth or returning configuration', async () => {
    const { id } = await configured();
    const response = await app.inject({ url: servers, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toContainEqual(
      expect.objectContaining({ id, modpackSource: 'modrinth' }),
    );
    for (const value of [project.id, old.id, 'keep-private', 'MODRINTH_VERSION']) {
      expect(response.body).not.toContain(value);
    }
    expect(requests).toHaveLength(0);
  });

  it('reports only compatible stable versions and rechecks after a pin', async () => {
    const { id } = await configured();
    const response = await summary(id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      project: { id: project.id, title: project.title },
      current: { id: old.id, versionNumber: old.version_number },
      update: { id: next.id, versionNumber: next.version_number },
    });
    expect((await pin(id)).statusCode).toBe(200);
    expect((await summary(id)).json()).toMatchObject({ current: { id: next.id }, update: null });
  });

  it('checks a page of identical packs twice with two readers and one metadata pair per pass', async () => {
    const { id } = await configured();
    const base = await prisma.server.findUniqueOrThrow({ where: { id } });
    const clones = Array.from({ length: 23 }, () => ({ ...base, id: newId('srv') }));
    await prisma.server.createMany({ data: clones });
    const page = [base, ...clones];
    const read = (serverId: string) =>
      app.inject({
        url: `${servers}/${serverId}/modpack/update`,
        headers,
        remoteAddress: '192.0.2.24',
      });
    for (const update of [next, null]) {
      rows = update ? [old, update] : [old];
      requests.length = 0;
      let index = 0;
      async function worker() {
        while (index < page.length) {
          const response = await read(page[index++]!.id);
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json()).toMatchObject({
            current: { id: old.id },
            update: update && { id: update.id },
          });
        }
      }
      await Promise.all([worker(), worker()]);
      expect(requests).toHaveLength(2);
    }
    expect((await read(id)).statusCode).toBe(429);
    expect(requests).toHaveLength(2);
  });

  it('retries after registry throttling and authorizes before reusing a warm result', async () => {
    const { id } = await configured();
    const base = await prisma.server.findUniqueOrThrow({ where: { id } });
    const clone = await prisma.server.create({ data: { ...base, id: newId('srv') } });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/version')) return new Response(null, { status: 429 });
      return fetchRegistry(url);
    });
    const throttled = await summary(id);
    expect(throttled.statusCode).toBe(429);
    expect(throttled.json().error.message).toMatch(/Modrinth.*request limit/);
    vi.stubGlobal('fetch', fetchRegistry);
    requests.length = 0;
    expect((await summary(clone.id)).json().current.id).toBe(old.id);
    expect(requests).toHaveLength(2);
    const outside = authHeaders(await createTestUser('member'));
    expect((await summary(id, outside)).statusCode).toBe(404);
    expect((await summary(id, await key(['console.read']))).statusCode).toBe(403);
    expect((await summary(id)).json().current.id).toBe(old.id);
    expect(requests).toHaveLength(2);
  });

  for (const read of [check, summary]) {
    describe(read === check ? 'server version history' : 'fleet update', () => {
      it.each(['sign-out', 'key revocation', 'grant loss', 'changed settings'])(
        'withholds a delayed pack lookup after %s',
        async (change) => {
          const { id } = await configured();
          const member = await createTestUser('member');
          const sub = await prisma.serverSubuser.create({
            data: {
              id: newId('sub'),
              serverId: id,
              userId: member.id,
              permissions: JSON.stringify(['server.view']),
            },
          });
          const auth =
            change === 'key revocation' ? await key(['server.view']) : authHeaders(member);
          vi.stubGlobal('fetch', async (url: string) => {
            const reply = await fetchRegistry(url);
            if (url.endsWith('/version')) {
              if (change === 'sign-out') {
                await prisma.session.updateMany({
                  where: { userId: member.id },
                  data: { revokedAt: new Date() },
                });
              } else if (change === 'key revocation') {
                await prisma.apiKey.deleteMany({ where: { userId: owner.id } });
              } else if (change === 'grant loss') {
                await prisma.serverSubuser.delete({ where: { id: sub.id } });
              } else {
                await prisma.server.update({ where: { id }, data: { variables: '{}' } });
              }
            }
            return reply;
          });
          const response = await read(id, auth);
          expect(requests).toHaveLength(2);
          expect(response.statusCode).toBe(
            change === 'changed settings' ? 409 : change === 'grant loss' ? 403 : 401,
          );
          expect(response.body).not.toContain(project.title);
          expect(response.body).not.toContain(old.id);
        },
      );
    });
  }

  it('rejects a check that crossed a pin and refreshes again after rollback', async () => {
    const { id } = await configured();
    const base = await prisma.server.findUniqueOrThrow({ where: { id } });
    const clone = await prisma.server.create({ data: { ...base, id: newId('srv') } });
    const started = new Deferred<void>();
    const resume = new Deferred<void>();
    vi.stubGlobal('fetch', async (url: string) => {
      const response = await fetchRegistry(url);
      if (url.endsWith('/version') && !started.settled) {
        started.resolve();
        await resume.promise;
      }
      return response;
    });
    const slow = summary(id).then((response) => response);
    await started.promise;
    try {
      expect((await pin(id)).statusCode).toBe(200);
    } finally {
      resume.resolve();
    }
    expect((await slow).statusCode).toBe(409);
    requests.length = 0;
    expect((await summary(clone.id)).json().update.id).toBe(next.id);
    expect(requests).toHaveLength(2);
    expect(
      (await pin(id, { ...target, versionId: old.id, expectedVersion: next.id })).statusCode,
    ).toBe(200);
    rows = [old];
    requests.length = 0;
    expect((await summary(id)).json()).toMatchObject({ current: { id: old.id }, update: null });
    expect(requests).toHaveLength(2);
  });

  it('does not report a stale runtime as current in the server list', async () => {
    const { id } = await configured();
    for (const drift of [{ loaders: ['quilt'] }, { game_versions: ['1.21.2'] }]) {
      rows = [{ ...old, ...drift }, next];
      const response = await summary(id);
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.message).toMatch(/Minecraft version or loader/);
      expect((await check(id)).json()).toMatchObject({
        current: { id: old.id },
        versions: [],
        update: null,
      });
      expect((await pin(id)).statusCode).toBe(400);
    }
    rows = [next];
    expect((await summary(id)).json()).toMatchObject({ current: null, update: null });
  });

  it('rejects mismatched primary paths during creation and staging', async () => {
    const { id } = await configured();
    const invalid = version(next.id, next.version_number, 2);
    invalid.files[0]!.url = invalid.files[0]!.url.replace(next.id, old.id);
    rows = [old, invalid];
    expect((await check(id)).json()).toMatchObject({ versions: [{ id: old.id }], update: null });
    expect((await pin(id)).statusCode).toBe(503);
    expect((await create({ MODRINTH_VERSION: next.id })).statusCode).toBe(503);
    expect((await check(id)).json().current.id).toBe(old.id);
  });

  it('requires view access to the specific server before making an upstream request', async () => {
    const { id } = await configured();
    const auth = authHeaders(await createTestUser('member'));
    expect((await summary(id, auth)).statusCode).toBe(404);
    expect((await summary(id, await key(['console.read']))).statusCode).toBe(403);
    expect(requests).toHaveLength(0);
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
  it.each(['grant', 'account', 'role', 'ownership', 'logout'] as const)(
    'rechecks %s inside the write after a registry lookup',
    async (change) => {
      const { id } = await configured();
      const actor = await createTestUser(change === 'role' ? 'admin' : 'member');
      const nextOwner = await createTestUser('member');
      const auth = authHeaders(actor);
      const sub = await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: actor.id,
          permissions: JSON.stringify(
            change === 'role' ? ['server.view'] : ['server.view', 'files.write', 'server.update'],
          ),
        },
      });
      const before = await prisma.server.findUniqueOrThrow({ where: { id } });
      resetModpackCache();
      let changed = false;
      vi.stubGlobal('fetch', async (url: string) => {
        const reply = await fetchRegistry(url);
        if (!changed) {
          changed = true;
          if (change === 'ownership')
            await prisma.server.update({ where: { id }, data: { ownerId: nextOwner.id } });
          if (change === 'grant')
            await prisma.serverSubuser.update({
              where: { id: sub.id },
              data: { permissions: JSON.stringify(['server.view', 'server.update']) },
            });
          if (change === 'role')
            await prisma.user.update({ where: { id: actor.id }, data: { role: 'member' } });
          if (change === 'account')
            await prisma.user.update({ where: { id: actor.id }, data: { suspended: true } });
          if (change === 'logout')
            await prisma.session.updateMany({
              where: { userId: actor.id },
              data: { revokedAt: new Date() },
            });
        }
        return reply;
      });
      const response = await pin(id, target, auth);
      expect(changed).toBe(true);
      expect(response.statusCode).toBe(change === 'ownership' ? 409 : 403);
      const after = await prisma.server.findUniqueOrThrow({ where: { id } });
      expect(after.variables).toBe(before.variables);
      expect(response.body).not.toContain('keep-private');
    },
  );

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

// A minimal stored ZIP with an index and optional bundled files. The native reader checks both
// headers, CRC and SHA-512. No binary fixture or dependency files are needed.
function indexArchive(files: unknown[], extras: [string, Uint8Array][] = [], loader = '0.16.0') {
  const bytes = Buffer.from(
    JSON.stringify({
      formatVersion: 1,
      game: 'minecraft',
      name: 'Sky Isles',
      versionId: 'test',
      dependencies: { minecraft: '1.21.1', 'fabric-loader': loader },
      files,
    }),
  );
  return storedZip('modrinth.index.json', bytes, extras);
}

describe('Modrinth file comparison', () => {
  const indexed = (path: string, server = 'required') => ({
    path,
    fileSize: 10,
    hashes: { sha1: 'e'.repeat(40) },
    env: { server },
    downloads: ['https://example.invalid/not-a-download.jar'],
  });
  const shared = indexed('mods/shared.jar');
  const client = indexed('client-only.jar', 'unsupported');
  const current = indexArchive([shared, client, indexed('gone'), indexed('settings')]);
  const proposed = indexArchive([shared, indexed('settings', 'optional'), indexed('added')]);
  const review = {
    ...target,
    gameVersion: '1.21.1',
    loader: 'fabric',
    currentSize: current.length,
    targetSize: proposed.length,
  };
  const published = (release: typeof old, bytes: Buffer) => ({
    ...release,
    files: [
      {
        ...release.files[0]!,
        size: bytes.length,
        hashes: { sha512: createHash('sha512').update(bytes).digest('hex') },
      },
    ],
  });
  const file = (bytes: Buffer) =>
    new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } });
  let address = 0;
  let downloads: Request[];
  let fetchFile: (bytes: Buffer) => Response | Promise<Response>;
  beforeEach(() => {
    // The production route limits comparisons per client IP. Keep buckets
    // independent while still exercising the limiter on repeated requests.
    address++;
    rows = [published(old, current), published(next, proposed)];
    downloads = [];
    fetchFile = file;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === 'https://api.modrinth.com') return fetchRegistry(request.url);
      downloads.push(request);
      if (request.url === old.files[0]!.url) return fetchFile(current);
      if (request.url === next.files[0]!.url) return fetchFile(proposed);
      throw new Error('Unexpected external request');
    });
  });

  async function compare(id: string, changes: Record<string, unknown> = {}, auth = headers) {
    return app.inject({
      method: 'POST',
      url: servers + '/' + id + '/modpack/compare',
      headers: auth,
      remoteAddress: '192.0.2.' + address,
      payload: { ...review, ...changes },
    });
  }

  describe('verified NeoForge incompatibility', () => {
    const neoForgeArchive = (build: string) =>
      storedZip(
        'modrinth.index.json',
        Buffer.from(
          JSON.stringify({
            formatVersion: 1,
            game: 'minecraft',
            name: 'Sky Isles',
            versionId: 'test',
            dependencies: { minecraft: '1.21.1', neoforge: build },
            files: [],
          }),
        ),
      );
    const compatible = neoForgeArchive('21.1.161');
    const mismatch = neoForgeArchive('21.4.161');
    const selectNeoForge = { MODRINTH_LOADER: 'neoforge' };
    const setArchives = (a: Buffer, b: Buffer) => {
      rows = [
        { ...published(old, a), loaders: ['neoforge'] },
        { ...published(next, b), loaders: ['neoforge'] },
      ];
      fetchFile = (bytes) => file(bytes === current ? a : b);
      resetModpackCache();
    };

    it('reports the wrong target and rejects the same pin until its digest changes', async () => {
      setArchives(compatible, mismatch);
      const server = await create(selectNeoForge);
      expect(server.statusCode, server.body).toBe(201);
      const { id } = server.json<Server>();
      const checked = await compare(id, {
        loader: 'neoforge',
        currentSize: compatible.length,
        targetSize: mismatch.length,
      });
      expect(checked.statusCode, checked.body).toBe(503);
      expect(checked.json().error.details).toEqual({
        packCheck: ['index'],
        incompatibleArchive: ['target'],
      });
      const rejected = await pin(id);
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.body).toContain('targets a different Minecraft version');

      expect(compatible.length).toBe(mismatch.length);
      setArchives(compatible, compatible);
      const updated = await pin(id);
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json().variables.MODRINTH_VERSION).toBe(next.id);
    });

    it('reports a wrong current release and still lets the operator move away from it', async () => {
      setArchives(mismatch, compatible);
      const server = await create(selectNeoForge);
      expect(server.statusCode, server.body).toBe(201);
      const { id } = server.json<Server>();
      const checked = await compare(id, {
        loader: 'neoforge',
        currentSize: mismatch.length,
        targetSize: compatible.length,
      });
      expect(checked.statusCode, checked.body).toBe(503);
      expect(checked.json().error.details).toEqual({
        packCheck: ['index'],
        incompatibleArchive: ['current'],
      });
      const moved = await pin(id);
      expect(moved.statusCode, moved.body).toBe(200);
      const rejected = await create(selectNeoForge);
      expect(rejected.statusCode, rejected.body).toBe(409);
    });

    it('blocks creation after previewing a verified incompatible archive', async () => {
      const bad = neoForgeArchive('21.4.163');
      setArchives(bad, compatible);
      const checked = await app.inject({
        method: 'POST',
        url: catalog + '/' + project.id + '/preview',
        headers,
        remoteAddress: '203.0.113.' + address,
        payload: {
          versionId: old.id,
          gameVersion: '1.21.1',
          loader: 'neoforge',
          size: bad.length,
        },
      });
      expect(checked.statusCode, checked.body).toBe(503);
      expect(checked.json().error.details).toEqual({
        packCheck: ['index'],
        incompatibleArchive: ['single'],
      });
      const rejected = await create(selectNeoForge);
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(await prisma.server.count()).toBe(0);
    });

    it('does not conclude incompatibility when the downloaded digest is wrong', async () => {
      const differentMismatch = neoForgeArchive('21.4.162');
      setArchives(compatible, differentMismatch);
      fetchFile = (bytes) => file(bytes === current ? compatible : mismatch);
      const server = await create(selectNeoForge);
      expect(server.statusCode, server.body).toBe(201);
      const { id } = server.json<Server>();
      const checked = await compare(id, {
        loader: 'neoforge',
        currentSize: compatible.length,
        targetSize: differentMismatch.length,
      });
      expect(checked.statusCode, checked.body).toBe(503);
      expect(checked.json().error.details).toEqual({ packCheck: ['integrity'] });
      const updated = await pin(id);
      expect(updated.statusCode, updated.body).toBe(200);
    });
  });

  describe('preview before creation', () => {
    async function preview(changes: Record<string, unknown> = {}, auth = headers, id = project.id) {
      return app.inject({
        method: 'POST',
        url: catalog + '/' + id + '/preview',
        headers: auth,
        remoteAddress: '203.0.113.' + address,
        payload: {
          versionId: old.id,
          gameVersion: '1.21.1',
          loader: 'fabric',
          size: current.length,
          ...changes,
        },
      });
    }

    it('reads one verified archive and only returns server counts, loader and sampled JARs', async () => {
      const bytes = indexArchive(
        [
          indexed('mods/z.jar'),
          indexed('mods/Á.JAR'),
          indexed('mods/friendly.jar', 'optional'),
          indexed('mods/client.jar', 'unsupported'),
          indexed('config/private.json'),
        ],
        [
          ['overrides/config/hidden.cfg', Buffer.from('obsolete')],
          ['server-overrides/config/hidden.cfg', Buffer.from('secret')],
          ['client-overrides/private.conf', Buffer.from('unused')],
        ],
      );
      rows = [published(old, bytes)];
      fetchFile = () => file(bytes);
      const response = await preview({ size: bytes.length });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({
        projectId: project.id,
        versionId: old.id,
        gameVersion: '1.21.1',
        loader: 'fabric',
        loaderVersion: '0.16.0',
        size: bytes.length,
        required: { count: 3, bytes: 30 },
        optional: { count: 1, bytes: 10 },
        clientOnly: 1,
        requiredMods: { count: 2, paths: ['mods/z.jar', 'mods/Á.JAR'] },
        overrides: { count: 1, bytes: 6 },
      });
      expect(response.body).not.toMatch(/private|secret|obsolete|hidden|https:|sha512|\.mrpack/);
      expect(downloads.map((item) => item.url)).toEqual([old.files[0]!.url]);
      expect(downloads[0]?.headers.has('authorization')).toBe(false);
      expect(await prisma.server.count()).toBe(0);
    });

    it('requires a session and an exact project ID even with a scoped API key', async () => {
      expect((await preview({}, {})).statusCode).toBe(401);
      expect((await preview({}, await key(['server.create']))).statusCode).toBe(403);
      expect((await preview({}, headers, project.slug)).statusCode).toBe(422);
      expect(requests).toHaveLength(0);
      expect(downloads).toHaveLength(0);
    });

    it('bounds preview requests and the rate before touching Modrinth', async () => {
      for (const invalid of [
        { versionId: '1.0.0' },
        { size: 0 },
        { size: 256 * 1024 ** 2 + 1 },
        { url: old.files[0]!.url, path: 'mods/test.jar' },
      ]) {
        expect((await preview(invalid)).statusCode).toBe(422);
      }
      expect((await preview()).statusCode).toBe(429);
      expect(requests).toHaveLength(0);
      expect(downloads).toHaveLength(0);
    });

    it('refuses stale release metadata before transferring anything', async () => {
      for (const invalid of [
        { size: current.length + 1 },
        { gameVersion: '1.20.1' },
        { loader: 'forge' },
        { versionId: 'Gone1234' },
      ]) {
        const response = await preview(invalid);
        expect(response.statusCode, response.body).toBe(409);
      }
      expect(downloads).toHaveLength(0);
    });

    it('distinguishes a changed download from an invalid index and never creates a server', async () => {
      const damaged = Buffer.alloc(current.length, 'private');
      fetchFile = () => file(damaged);
      const changed = await preview();
      expect(changed.statusCode).toBe(503);
      expect(changed.json().error.details).toEqual({ packCheck: ['integrity'] });
      rows = [published(old, damaged)];
      const invalid = await preview();
      expect(invalid.statusCode).toBe(503);
      expect(invalid.json().error.details).toEqual({ packCheck: ['index'] });
      expect(invalid.body).not.toContain('private');
      expect(await prisma.server.count()).toBe(0);
    });

    it('holds at most one slot per account and two total until both archive workers stop', async () => {
      const users = [
        headers,
        authHeaders(await createTestUser()),
        authHeaders(await createTestUser()),
      ];
      const held = new Deferred<void>();
      fetchFile = async (bytes) => {
        await held.promise;
        return file(bytes);
      };
      const a = preview();
      try {
        await vi.waitFor(() => expect(downloads).toHaveLength(1), { timeout: 5000 });
        expect((await preview()).statusCode).toBe(429);
        const b = preview({}, users[1]);
        try {
          await vi.waitFor(() => expect(downloads).toHaveLength(2), { timeout: 5000 });
          expect((await preview({}, users[2])).statusCode).toBe(429);
          expect(downloads).toHaveLength(2);
        } finally {
          held.resolve();
          expect((await b).statusCode).toBe(200);
        }
      } finally {
        held.resolve();
        expect((await a).statusCode).toBe(200);
      }
    });
  });

  describe('checking required JARs on disk', () => {
    const content = Buffer.from('match');
    const sha512 = createHash('sha512').update(content).digest('hex');
    const row = (name: string, side = 'required') => ({
      ...indexed('mods/' + name + '.jar', side),
      fileSize: content.length,
      hashes: { sha512 },
    });
    const fixture = indexArchive(
      [
        row('match'),
        row('absent'),
        row('short'),
        row('edited'),
        row('link'),
        row('client', 'unsupported'),
        row('optional', 'optional'),
        row('bundled'),
        indexed('config/game.json'),
        indexed('mods/unhashed.jar'),
      ],
      [['server-overrides/mods/bundled.jar', content]],
    );
    async function server(bytes = fixture) {
      const { id } = await configured();
      await prisma.server.update({ where: { id }, data: { status: 'offline' } });
      const dir = join(serverDataDir(id), 'mods');
      await mkdir(dir, { recursive: true });
      rows = [published(old, bytes), published(next, proposed)];
      fetchFile = () => file(bytes);
      return { id, dir };
    }
    function verify(id: string, changes: Record<string, unknown> = {}, auth = headers) {
      return app.inject({
        method: 'POST',
        url: servers + '/' + id + '/modpack/check-files',
        headers: auth,
        remoteAddress: '198.51.100.' + address,
        payload: {
          projectId: review.projectId,
          expectedVersion: old.id,
          gameVersion: review.gameVersion,
          loader: review.loader,
          currentSize: fixture.length,
          ...changes,
        },
      });
    }
    it('advertises unavailable checks before transferring an archive and rechecks on POST', async () => {
      const { id } = await server();
      expect((await check(id)).json().current.fileChecksAvailable).toBe(true);
      rows = [
        { ...old, files: old.files.map((entry) => ({ ...entry, size: fixture.length })) },
        published(next, proposed),
      ];
      const catalog = await check(id);
      expect(catalog.json()).toMatchObject({
        current: { id: old.id, fileChecksAvailable: false },
        update: { id: next.id, fileChecksAvailable: true },
      });
      expect(catalog.body).not.toMatch(/sha512|\.mrpack/);
      const result = await verify(id);
      expect(result.statusCode, result.body).toBe(503);
      expect(result.json().error.details).toEqual({ packCheck: ['metadata'] });
      expect(downloads).toHaveLength(0);
    });

    it('scales the worker timeout to the verified plan and keeps ordinary requests short', async () => {
      const { id } = await server();
      const worker = vi.spyOn(await import('../../lib/native.js'), 'runNative');
      try {
        for (const [count, size, timeoutMs] of [
          [1, 1, 35_000],
          [1, 256 * 1024 ** 2, 35_000],
          [16, 256 * 1024 ** 2, 98_000],
        ] as const) {
          const bytes = indexArchive(
            Array.from({ length: count }, (_, i) => ({ ...row('large-' + i), fileSize: size })),
          );
          rows = [published(old, bytes), published(next, proposed)];
          fetchFile = () => file(bytes);
          const result = await verify(id, { currentSize: bytes.length });
          expect(result.statusCode, result.body).toBe(200);
          expect(result.json().missing.count).toBe(count);
          const call = worker.mock.calls.find(([kind]) => kind === 'platter-storage');
          expect(call?.[3].timeoutMs).toBe(timeoutMs);
          worker.mockClear();
        }
      } finally {
        worker.mockRestore();
      }
    });

    it('distinguishes limits, ambiguous contents and a digest failure without exposing the index', async () => {
      const { id } = await server();
      const huge = indexArchive(
        Array.from({ length: 17 }, (_, i) => ({
          ...row('private-' + i),
          fileSize: 256 * 1024 ** 2,
        })),
      );
      const invalid = indexArchive([row('private'), row('private')]);
      const mixed = indexArchive(
        [row('private')],
        [
          ['overrides/mods/private.jar', content],
          ['overrides/mods/private.jar', content],
        ],
      );
      for (const [reason, bytes] of [
        ['limits', huge],
        ['index', invalid],
        ['overrides', mixed],
        ['integrity', fixture],
      ] as const) {
        rows = [published(old, bytes), published(next, proposed)];
        fetchFile = () => file(reason === 'integrity' ? Buffer.alloc(bytes.length) : bytes);
        const result = await verify(id, { currentSize: bytes.length });
        expect(result.statusCode, result.body).toBe(503);
        expect(result.json().error.details, result.body).toEqual({ packCheck: [reason] });
        expect(result.body).not.toMatch(/private|\.jar|https:|sha512|\.mrpack/);
      }
      expect(downloads).toHaveLength(4);
    });

    it('lists undeclared direct JAR names only on request and never reads their contents', async () => {
      const { id, dir } = await server();
      const sentry = 'private extra mod body';
      for (const name of [
        'match',
        'optional',
        'client',
        'bundled',
        'unhashed',
        'local',
        'old-v1',
      ]) {
        await writeFile(join(dir, name + '.jar'), name === 'match' ? content : sentry);
      }
      await writeFile(join(dir, 'other.JAR'), sentry);
      await writeFile(join(dir, 'other.jar.disabled'), sentry);
      await mkdir(join(dir, 'nested'));
      await writeFile(join(dir, 'nested', 'never-list.jar'), sentry);
      const base = await verify(id);
      expect(base.statusCode, base.body).toBe(200);
      expect(base.json()).not.toHaveProperty('extraJars');
      expect(base.body).not.toMatch(/mods\/(local|old-v1|other)/);
      const report = await verify(id, { includeExtraJars: true });
      expect(report.statusCode, report.body).toBe(200);
      expect(report.headers['cache-control']).toBe('no-store');
      expect(report.json()).toMatchObject({
        matched: 1,
        hashedBytes: content.length,
        complete: false,
        extraJars: {
          count: 3,
          paths: ['mods/local.jar', 'mods/old-v1.jar', 'mods/other.JAR'],
          complete: true,
        },
      });
      expect(report.body).not.toMatch(
        /private|never-list|knownOtherJars|sha512|client\.jar|optional\.jar|bundled\.jar|unhashed\.jar/,
      );
      const cleared = await verify(id, { includeExtraJars: false });
      expect(cleared.json()).not.toHaveProperty('extraJars');
      expect(cleared.body).not.toMatch(/mods\/(local|old-v1|other)/);
      expect(await readFile(join(dir, 'old-v1.jar'), 'utf8')).toBe(sentry);
      expect(downloads).toHaveLength(3);
    });

    it('withholds the optional names after file access is lost at the end of the scan', async () => {
      const { id, dir } = await server();
      await writeFile(join(dir, 'private-addon.jar'), content);
      const reader = await createTestUser('member');
      const grant = await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: reader.id,
          permissions: JSON.stringify(['server.view', 'files.read']),
        },
      });
      const startup = await import('../../services/modpack-boot.js');
      const observation = vi.spyOn(startup, 'describePackBoot').mockImplementationOnce(async () => {
        await prisma.serverSubuser.delete({ where: { id: grant.id } });
        return {
          state: 'unknown',
          attemptedAt: null,
          readyAt: null,
          settingsChanged: null,
          loader: 'unavailable',
        };
      });
      try {
        const result = await verify(id, { includeExtraJars: true }, authHeaders(reader));
        expect(observation).toHaveBeenCalledTimes(1);
        expect(result.statusCode).toBe(403);
        expect(result.body).not.toMatch(/private-addon|extraJars|mods\//);
      } finally {
        observation.mockRestore();
      }
    });

    it('keeps the base report when optional and required entries have ambiguous Unicode aliases', async () => {
      const bytes = indexArchive([row('Café'), row('Cafe\u0301', 'optional')]);
      const { id, dir } = await server(bytes);
      await writeFile(join(dir, 'Café.jar'), content);
      await writeFile(join(dir, 'unknown.jar'), content);
      const result = await verify(id, { currentSize: bytes.length, includeExtraJars: true });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ complete: true, matched: 1, extraJars: null });
      expect(result.body).not.toContain('unknown.jar');
    });

    it('retains a complete hash result when only the optional inventory is partial', async () => {
      const bytes = indexArchive([row('match')], [['overrides/mods/extra-from-pack.jar', content]]);
      const { id, dir } = await server(bytes);
      await writeFile(join(dir, 'match.jar'), content);
      await writeFile(join(dir, 'extra-from-pack.jar'), content);
      await symlink('match.jar', join(dir, 'unsafe-alias.jar'));
      for (let i = 0; i < 33; i++) {
        await writeFile(join(dir, 'extra-' + String(i).padStart(2, '0') + '.jar'), content);
      }
      const result = await verify(id, { currentSize: bytes.length, includeExtraJars: true });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({
        complete: true,
        matched: 1,
        hashedBytes: content.length,
        extraJars: { complete: false, count: 33 },
      });
      expect(result.json().extraJars.paths).toHaveLength(30);
      expect(result.body).not.toMatch(/unsafe-alias|extra-30|extra-from-pack/);
    });

    it('recognizes declared names even if the configured pack has no hashable mods', async () => {
      const bytes = indexArchive([row('Café', 'optional'), indexed('config/settings.json')]);
      const { id, dir } = await server(bytes);
      await writeFile(join(dir, 'CAFE\u0301.JAR'), content);
      await writeFile(join(dir, 'utility.jar'), content);
      const result = await verify(id, { currentSize: bytes.length, includeExtraJars: true });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({
        complete: false,
        expected: 0,
        hashedBytes: 0,
        extraJars: { complete: true, count: 1, paths: ['mods/utility.jar'] },
      });
    });

    it.each([
      { includeExtraJars: 'true' },
      { includeExtraJars: 1 },
      { includeExtraJars: null },
      { includeExtraJars: true, knownOtherJars: [] },
      { includeExtraJars: true, path: 'mods' },
    ])('rejects invalid inventory request %# before contacting the catalog', async (invalid) => {
      const { id } = await server();
      expect((await verify(id, invalid)).statusCode).toBe(422);
      expect(downloads).toHaveLength(0);
      expect(requests).toHaveLength(0);
    });

    it('reports only required indexed JARs, does not follow links or change the running server', async () => {
      const { id, dir } = await server();
      const before = await prisma.server.update({ where: { id }, data: { status: 'running' } });
      await Promise.all([
        writeFile(join(dir, 'match.jar'), content),
        writeFile(join(dir, 'short.jar'), 'a'),
        writeFile(join(dir, 'edited.jar'), 'other'),
        writeFile(join(dir, 'local-extra.jar'), 'private'),
        symlink('match.jar', join(dir, 'link.jar')),
      ]);
      const result = await verify(id);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.json()).toMatchObject({
        versionId: old.id,
        projectId: project.id,
        expected: 5,
        matched: 1,
        complete: false,
        hashedBytes: 10,
        missing: { count: 1, paths: ['mods/absent.jar'] },
        changed: { count: 2, paths: ['mods/edited.jar', 'mods/short.jar'] },
        unsafe: { count: 1, paths: ['mods/link.jar'] },
        unchecked: { count: 0, paths: [] },
        excluded: { optional: 1, clientOnly: 1, other: 1, unverifiable: 1, overridden: 1 },
      });
      expect(result.body).not.toMatch(
        /local-extra|private|https:|sha512|bundled\.jar|match\.jar|\.json/,
      );
      expect(result.body).not.toContain(sha512);
      expect(downloads.map((request) => request.url)).toEqual([old.files[0]!.url]);
      expect(await readFile(join(dir, 'edited.jar'), 'utf8')).toBe('other');
      expect(await prisma.server.findUnique({ where: { id } })).toEqual(before);
    });
    it('compares the same live loader only while console access is granted', async () => {
      const { id } = await server();
      const base = await prisma.server.findUniqueOrThrow({ where: { id } });
      const boot = { id: 'private-container', startedAt: '2026-01-01T00:00:00.000000123Z' };
      const startup = new PackStartup();
      startup.observe(boot, '[main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader 0.16.0');
      const attempted = attemptedPack(
        JSON.parse(base.variables),
        base.memoryMb,
        boot.id,
        new Date('2026-01-01T00:00:00Z'),
      );
      const modpackBoot = readyPack(attempted, startup.ready(boot));
      await prisma.server.update({
        where: { id },
        data: { modpackBoot, status: 'running', containerId: boot.id },
      });
      const dto = await app.inject({ url: servers + '/' + id, headers });
      expect(dto.statusCode).toBe(200);
      expect(dto.json()).not.toHaveProperty('modpackBoot');
      const driver = await getDriver(nodeId);
      const reader = await createTestUser('member');
      const auth = authHeaders(reader);
      const basic = ['server.view', 'files.read'];
      const sub = await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: reader.id,
          permissions: JSON.stringify(basic),
        },
      });
      const active = {
        ...(await driver.inspect(id)),
        ...boot,
        running: true,
        state: 'running',
        exists: true,
      };
      const inspect = vi.spyOn(driver, 'inspect').mockResolvedValue(active);
      const grant = async (perms: string[]) =>
        prisma.serverSubuser.update({
          where: { id: sub.id },
          data: { permissions: JSON.stringify(perms) },
        });
      try {
        const restricted = await verify(id, {}, auth);
        expect(restricted.json()).toMatchObject({
          boot: { state: 'ready', loader: 'unavailable' },
        });
        expect(inspect).not.toHaveBeenCalled();
        await grant([...basic, 'console.read']);
        const report = await verify(id, {}, auth);
        expect(report.json()).toMatchObject({
          boot: { state: 'ready', settingsChanged: false, loader: 'same' },
        });
        expect(report.body).not.toMatch(/private-container|0\.16\.0|modpackBoot|[a-f0-9]{64}/);
        inspect.mockResolvedValueOnce({ ...active, startedAt: '2026-01-01T00:00:00.000000124Z' });
        expect((await verify(id, {}, auth)).json()).toMatchObject({
          boot: { loader: 'unavailable' },
        });
        inspect.mockImplementationOnce(async () => {
          await grant(basic);
          return active;
        });
        expect((await verify(id, {}, auth)).json()).toMatchObject({
          boot: { loader: 'unavailable' },
        });
      } finally {
        inspect.mockRestore();
      }
    });
    it('separates local installer evidence from identical JARs and keeps the record private', async () => {
      const single = indexArchive([row('match')]);
      const { id, dir } = await server(single);
      const marker = join(serverDataDir(id), '.modrinth-modpack-manifest.json');
      await writeFile(join(dir, 'match.jar'), content);
      for (const [versionId, installerRecord] of [
        [undefined, 'missing'],
        ['Other123', 'different'],
        [old.id, 'same'],
        ['invalid', 'unavailable'],
      ] as const) {
        if (versionId) await writeFile(marker, JSON.stringify({ versionId, files: ['private'] }));
        const result = await verify(id, { currentSize: single.length });
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json()).toMatchObject({ complete: true, matched: 1, installerRecord });
        expect(result.body).not.toMatch(/Other123|private|manifest|invalid/);
      }
    });

    it('compares the installer record even when there are no eligible JARs', async () => {
      const bytes = indexArchive([row('client', 'unsupported')]);
      const { id } = await server(bytes);
      await writeFile(
        join(serverDataDir(id), '.modrinth-modpack-manifest.json'),
        JSON.stringify({ versionId: old.id }),
      );
      const result = await verify(id, { currentSize: bytes.length });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({
        complete: false,
        expected: 0,
        matched: 0,
        installerRecord: 'same',
      });
    });

    it('distinguishes a clean hash check from an empty or partial index and caps previews', async () => {
      const single = indexArchive([row('match')]);
      const { id, dir } = await server(single);
      await writeFile(join(dir, 'match.jar'), content);
      const run = async (bytes: Buffer) => {
        rows = [published(old, bytes)];
        fetchFile = () => file(bytes);
        const result = await verify(id, { currentSize: bytes.length });
        expect(result.statusCode, result.body).toBe(200);
        return result.json<ModpackFileCheck>();
      };
      expect(await run(single)).toMatchObject({
        complete: true,
        expected: 1,
        matched: 1,
        hashedBytes: 5,
      });
      expect(await run(indexArchive([row('client', 'unsupported')]))).toMatchObject({
        complete: false,
        expected: 0,
        matched: 0,
        hashedBytes: 0,
        excluded: { clientOnly: 1 },
      });
      const many = await run(
        indexArchive(Array.from({ length: 55 }, (_, i) => row('missing-' + i))),
      );
      expect(many.missing.count).toBe(55);
      expect(many.missing.paths).toHaveLength(30);
    });
    it('accepts a reader, rejects keys, checks both grants and accepts no path or hash input', async () => {
      const { id } = await server();
      const reader = await createTestUser('member');
      const auth = authHeaders(reader);
      const sub = await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: reader.id,
          permissions: JSON.stringify(['server.view']),
        },
      });
      expect((await verify(id, { includeExtraJars: true }, auth)).statusCode).toBe(403);
      expect((await verify(id, {}, await key(['server.view', 'files.read']))).statusCode).toBe(403);
      expect((await verify(id, { path: 'mods/test.jar', sha512 })).statusCode).toBe(422);
      expect(downloads).toHaveLength(0);
      expect(requests).toHaveLength(0);
      await prisma.serverSubuser.update({
        where: { id: sub.id },
        data: { permissions: JSON.stringify(['server.view', 'files.read']) },
      });
      expect((await verify(id, {}, auth)).statusCode).toBe(200);
    });
    it('rejects a stale pin, runtime or size and refuses a suspended server before transfer', async () => {
      const { id } = await server();
      for (const change of [
        { expectedVersion: next.id },
        { loader: 'forge' },
        { currentSize: fixture.length + 1 },
      ]) {
        expect((await verify(id, change)).statusCode).toBe(409);
      }
      await prisma.server.update({ where: { id }, data: { suspended: true } });
      expect((await verify(id)).statusCode).toBe(409);
      expect(downloads).toHaveLength(0);
    });
    it('holds the per-server comparison slot and discards a check if the owner repins during download', async () => {
      const { id } = await server();
      const resume = new Deferred<void>();
      fetchFile = async () => {
        await resume.promise;
        return file(fixture);
      };
      const pending = verify(id);
      try {
        await vi.waitFor(() => expect(downloads).toHaveLength(1), { timeout: 5000 });
        expect((await compare(id)).statusCode).toBe(429);
        await prisma.server.update({ where: { id }, data: { variables: '{}' } });
      } finally {
        resume.resolve();
      }
      expect((await pending).statusCode).toBe(409);
    });
    it.each(['access', 'session'])(
      'withholds results if the reader loses %s during the transfer',
      async (change) => {
        const { id } = await server();
        const reader = await createTestUser('member');
        const sub = await prisma.serverSubuser.create({
          data: {
            id: newId('sub'),
            serverId: id,
            userId: reader.id,
            permissions: JSON.stringify(['server.view', 'files.read']),
          },
        });
        fetchFile = async () => {
          if (change === 'session')
            await prisma.session.updateMany({
              where: { userId: reader.id },
              data: { revokedAt: new Date() },
            });
          else
            await prisma.serverSubuser.update({
              where: { id: sub.id },
              data: { permissions: JSON.stringify(['server.view']) },
            });
          return file(fixture);
        };
        expect((await verify(id, {}, authHeaders(reader))).statusCode).toBe(403);
        expect(downloads).toHaveLength(1);
      },
    );
  });

  it('compares the two verified indexes online without changing settings, staging a pack or returning private data', async () => {
    const { id } = await configured();
    const before = await prisma.server.update({ where: { id }, data: { status: 'running' } });
    // Missing Content-Length is allowed only when the stream itself is exact.
    fetchFile = (bytes) => new Response(new Uint8Array(bytes));
    const result = await compare(id);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({
      current: { required: 3, optional: 0, bytes: 30 },
      target: { required: 2, optional: 1, bytes: 30 },
      added: { count: 1, paths: ['added'] },
      removed: { count: 1, paths: ['gone'] },
      changed: { count: 1, paths: ['settings'] },
      unchanged: 1,
      reusedJars: { count: 0, paths: [] },
      serverProperties: null,
      loaderVersions: { current: '0.16.0', target: '0.16.0' },
      overrides: {
        current: { count: 0, bytes: 0 },
        target: { count: 0, bytes: 0 },
        added: { count: 0, paths: [] },
        removed: { count: 0, paths: [] },
        changed: { count: 0, paths: [] },
        unchanged: 0,
      },
    });
    expect(requests.map((url) => url.pathname).sort()).toEqual([
      '/v2/project/Pack1234',
      '/v2/project/Pack1234/version',
    ]);
    expect(downloads.map((r) => r.url)).toEqual([old.files[0]!.url, next.files[0]!.url]);
    for (const request of downloads) {
      expect(request.redirect).toBe('error');
      expect(request.headers.get('accept-encoding')).toBe('identity');
      for (const header of ['authorization', 'cookie', 'x-api-key'])
        expect(request.headers.has(header)).toBe(false);
    }
    expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(await prisma.auditLog.count({ where: { action: 'server.updated', targetId: id } })).toBe(
      0,
    );
  });

  it('requires an authenticated browser session and all three server permissions', async () => {
    const { id } = await configured();
    expect((await compare(id, {}, {})).statusCode).toBe(401);
    expect((await compare(id, {}, await key(SERVER_PERMISSIONS))).statusCode).toBe(403);
    const member = await createTestUser('member');
    expect((await compare(id, {}, authHeaders(member))).statusCode).toBe(404);
    expect(requests).toHaveLength(0);
    expect(downloads).toHaveLength(0);
  });

  it('refuses each missing collaborator grant before any network work', async () => {
    const { id } = await configured();
    const member = await createTestUser('member');
    const auth = authHeaders(member);
    const grants = ['server.update', 'server.view', 'files.write'];
    const sub = await prisma.serverSubuser.create({
      data: { id: newId('sub'), serverId: id, userId: member.id, permissions: '[]' },
    });
    for (const missing of grants) {
      await prisma.serverSubuser.update({
        where: { id: sub.id },
        data: { permissions: JSON.stringify(grants.filter((g) => g !== missing)) },
      });
      expect((await compare(id, {}, auth)).statusCode, missing).toBe(403);
    }
    expect(requests).toHaveLength(0);
    expect(downloads).toHaveLength(0);
    await prisma.serverSubuser.update({
      where: { id: sub.id },
      data: { permissions: JSON.stringify(grants) },
    });
    expect((await compare(id, {}, auth)).statusCode).toBe(200);
  });

  it('rejects extra controls, oversized transfers and non-ID pins before metadata lookup', async () => {
    const { id } = await configured();
    for (const bad of [
      { url: old.files[0]!.url },
      { targetSize: 256 * 1024 * 1024 + 1 },
      { currentSize: 0 },
      { expectedVersion: '1.0' },
    ]) {
      expect((await compare(id, bad)).statusCode).toBe(422);
    }
    expect(requests).toHaveLength(0);
    expect(downloads).toHaveLength(0);
  });

  it('rejects stale, unchanged and suspended requests and throttles a fifth request', async () => {
    const { id } = await configured();
    expect((await compare(id, { expectedVersion: beta.id })).statusCode).toBe(409);
    expect((await compare(id, { versionId: old.id })).statusCode).toBe(409);
    await prisma.server.update({ where: { id }, data: { suspended: true } });
    expect((await compare(id)).statusCode).toBe(409);
    await prisma.server.update({
      where: { id },
      data: {
        suspended: false,
        variables: JSON.stringify({ TYPE: 'MODRINTH', MODRINTH_MODPACK: project.id }),
      },
    });
    expect((await compare(id)).statusCode).toBe(409);
    expect((await compare(id)).statusCode).toBe(429);
    expect(requests).toHaveLength(0);
    expect(downloads).toHaveLength(0);
  });

  it('checks both reviewed sizes and runtime constraints before downloading either archive', async () => {
    const { id } = await configured();
    for (const mismatch of [
      { currentSize: current.length + 1 },
      { targetSize: proposed.length + 1 },
      { gameVersion: '1.20.1' },
      { loader: 'forge' },
    ]) {
      const result = await compare(id, mismatch);
      expect(result.statusCode, result.body).toBe(409);
    }
    expect(downloads).toHaveLength(0);
  });

  it('reports a stale review if a release vanishes or its runtime changes', async () => {
    const { id } = await configured();
    const a = published(old, current);
    const b = published(next, proposed);
    for (const changed of [
      [a],
      [b],
      [a, { ...b, loaders: ['forge'] }],
      [{ ...a, game_versions: ['1.20.1'] }, b],
    ]) {
      rows = changed;
      const result = await compare(id);
      expect(result.statusCode, result.body).toBe(409);
    }
    expect(downloads).toHaveLength(0);
  });

  it('requires both archive checksums and exact project and version CDN paths up front', async () => {
    const { id } = await configured();
    for (const missing of [old.id, next.id]) {
      rows = [published(old, current), published(next, proposed)].map((release) =>
        release.id === missing
          ? { ...release, files: release.files.map((file) => ({ ...file, hashes: undefined })) }
          : release,
      );
      const result = await compare(id);
      expect(result.statusCode, result.body).toBe(503);
    }
    for (const wrong of [project.id, next.id]) {
      const remote = published(next, proposed);
      remote.files[0]!.url = remote.files[0]!.url.replace(wrong, 'Other123');
      rows = [published(old, current), remote];
      expect((await compare(id)).statusCode).toBe(503);
    }
    expect(downloads).toHaveLength(0);
  });

  it('refuses a different project, another Minecraft type and a different game', async () => {
    const { id, variables } = await configured();
    expect((await compare(id, { projectId: 'Other123' })).statusCode).toBe(409);
    requests.length = 0;
    await prisma.server.update({
      where: { id },
      data: { variables: JSON.stringify({ ...variables, TYPE: 'VANILLA' }) },
    });
    expect((await compare(id)).statusCode).toBe(400);
    await prisma.server.update({
      where: { id },
      data: { blueprintKey: 'minecraft-bedrock', variables: JSON.stringify(variables) },
    });
    expect((await compare(id)).statusCode).toBe(400);
    expect(requests).toHaveLength(0);
    expect(downloads).toHaveLength(0);
  });

  it('rejects network failure, absent data and misleading lengths without starting the second download', async () => {
    const { id } = await configured();
    for (const fail of [
      () => {
        throw new Error('keep-private');
      },
      () => new Response(null),
      () => new Response('keep-private', { status: 503 }),
      () => new Response(new Uint8Array(current), { headers: { 'content-length': '4' } }),
    ]) {
      fetchFile = fail;
      const result = await compare(id);
      expect(result.statusCode, result.body).toBe(503);
      expect(result.body).not.toContain('keep-private');
    }
    expect(downloads.map((r) => r.url)).toEqual(Array(4).fill(old.files[0]!.url));
  });

  it('checks actual body sizes, published SHA-512 and ZIP data without exposing bytes', async () => {
    const { id } = await configured();
    const damaged = Buffer.alloc(proposed.length, 'keep-private');
    // A bad digest and an authentic, malformed ZIP are different failures.
    for (const [bytes, publishedBytes] of [
      [proposed.subarray(1), proposed],
      [Buffer.concat([proposed, Buffer.of(0)]), proposed],
      [damaged, proposed],
      [damaged, damaged],
    ] as const) {
      rows = [published(old, current), published(next, publishedBytes)];
      fetchFile = (body) =>
        body === current ? file(current) : new Response(new Uint8Array(bytes));
      const result = await compare(id);
      expect(result.statusCode, result.body).toBe(503);
      expect(result.body).not.toMatch(/keep-private|\.mrpack|sha512":/);
    }
    expect(downloads).toHaveLength(8);
  });

  describe('optional bundled configuration check', () => {
    const optedIn = { checkLocalConfig: true };
    const grants = ['server.view', 'server.update', 'files.write'];
    async function provision() {
      const { id } = await configured();
      await prisma.server.update({ where: { id }, data: { status: 'offline' } });
      const root = serverDataDir(id);
      await mkdir(join(root, 'config', 'nested'), { recursive: true });
      return { id, root };
    }

    it('reads only explicitly requested configuration and separates local changes from pack changes', async () => {
      const { id, root } = await provision();
      const extras = (entries: Record<string, string>): [string, Buffer][] =>
        Object.entries(entries).map(([name, value]) => [name, Buffer.from(value)]);
      const first = indexArchive(
        [shared],
        extras({
          'overrides/config/changed.toml': 'source',
          'overrides/config/unchanged.ini': 'source',
          'overrides/config/my.cfg': 'before',
          'overrides/config/gone.txt': 'source',
          'overrides/config/removed.txt': 'source',
          'overrides/config/nested/changed.json': 'source',
          'overrides/config/link.toml': 'source',
          'overrides/server.properties': 'ignore',
        }),
      );
      const second = indexArchive(
        [shared],
        extras({
          'overrides/config/changed.toml': 'target',
          'overrides/config/unchanged.ini': 'source',
          'overrides/config/my.cfg': 'target',
          'overrides/config/nested/changed.json': 'lower',
          'server-overrides/config/nested/changed.json': 'actual',
          'server-overrides/config/link.toml': 'target',
          'overrides/defaultconfigs/new.txt': 'target',
          'overrides/config/add.txt': 'target',
          'client-overrides/config/client.txt': 'client',
          'server-overrides/world/region/world.dat': 'ignore',
        }),
      );
      rows = [published(old, first), published(next, second)];
      fetchFile = (body) => file(body === current ? first : second);
      const contents = {
        'config/changed.toml': 'edited',
        'config/unchanged.ini': 'edited',
        'config/my.cfg': 'before',
        'config/removed.txt': 'edited',
        'config/nested/changed.json': 'actual',
        'config/add.txt': 'edited',
        'config/undeclared.toml': 'secret-setting',
        'server.properties': 'password=secret-setting',
      };
      for (const [name, value] of Object.entries(contents))
        await writeFile(join(root, name), value);
      await symlink('../server.properties', join(root, 'config/link.toml'));

      const sizes = { currentSize: first.length, targetSize: second.length };
      const archiveOnly = await compare(id, sizes);
      expect(archiveOnly.statusCode, archiveOnly.body).toBe(200);
      expect(archiveOnly.json()).not.toHaveProperty('localConfig');
      expect(archiveOnly.body).not.toMatch(/configPlan|sha256|secret-setting|undeclared/);
      const result = await compare(id, { ...sizes, ...optedIn });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers['cache-control']).toBe('no-store');
      const { localConfig, ...archives } = result.json();
      expect(archives).toEqual(archiveOnly.json());
      expect(localConfig).toMatchObject({
        checkedAt: expect.any(String),
        complete: false,
        omitted: 0,
        matchedCurrent: 1,
        matchedTarget: 1,
        pending: 1,
        missing: { count: 1, paths: ['config/gone.txt'] },
        conflicts: { count: 1, paths: ['config/add.txt'] },
        modified: { count: 2, paths: ['config/changed.toml', 'config/unchanged.ini'] },
        removedModified: { count: 1, paths: ['config/removed.txt'] },
        unsafe: { count: 1, paths: ['config/link.toml'] },
        unchecked: { count: 0, paths: [] },
      });
      expect(localConfig.hashedBytes).toBe(36);
      expect(result.body).not.toMatch(
        /configPlan|sha256|secret-setting|undeclared|edited|[a-f0-9]{64}|client\.txt/,
      );
      expect(result.body).not.toContain(root);
      expect(downloads).toHaveLength(4);
      for (const [name, value] of Object.entries(contents))
        expect(await readFile(join(root, name), 'utf8')).toBe(value);
    });

    it('preserves the archive diff but skips local reads for ambiguous Unicode names', async () => {
      const { id } = await provision();
      const first = indexArchive(
        [shared],
        [
          ['overrides/config/é.toml', Buffer.from('A')],
          ['overrides/config/e\u0301.toml', Buffer.from('B')],
        ],
      );
      rows = [published(old, first), published(next, proposed)];
      fetchFile = (body) => file(body === current ? first : proposed);
      const result = await compare(id, { ...optedIn, currentSize: first.length });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({
        localConfig: null,
        overrides: { current: { count: 2 } },
      });
      expect(result.body).not.toMatch(/configPlan|sha256|[a-f0-9]{64}/);
    });

    it('reports a checked empty config plan separately from an unavailable one', async () => {
      const { id } = await provision();
      const result = await compare(id, optedIn);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().localConfig).toMatchObject({
        complete: true,
        omitted: 0,
        matchedTarget: 0,
        matchedCurrent: 0,
        pending: 0,
        hashedBytes: 0,
        missing: { count: 0, paths: [] },
      });
    });

    it('requires files.read for the disk check but preserves normal comparison for a pack writer', async () => {
      const { id } = await provision();
      const reader = await createTestUser('member');
      const auth = authHeaders(reader);
      await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: reader.id,
          permissions: JSON.stringify(grants),
        },
      });
      expect((await compare(id, optedIn, auth)).statusCode).toBe(403);
      expect((await compare(id, optedIn, await key(SERVER_PERMISSIONS))).statusCode).toBe(403);
      expect(requests).toHaveLength(0);
      expect(downloads).toHaveLength(0);
      const result = await compare(id, { checkLocalConfig: false }, auth);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).not.toHaveProperty('localConfig');
      expect(downloads).toHaveLength(2);
    });

    it('accepts neither client plans nor paths and rejects a stale loader or a transitional server before download', async () => {
      const { id } = await provision();
      expect((await compare(id, { ...optedIn, configPlan: { entries: [] } })).statusCode).toBe(422);
      expect((await compare(id, { ...optedIn, path: 'config/add.txt' })).statusCode).toBe(422);
      expect((await compare(id, { ...optedIn, loader: 'forge' })).statusCode).toBe(409);
      await prisma.server.update({ where: { id }, data: { status: 'starting' } });
      expect((await compare(id, optedIn)).statusCode).toBe(409);
      expect(downloads).toHaveLength(0);
      expect(requests).toHaveLength(0);
    });

    it.each(['suspended', 'revoked', 'moved', 'signed out'] as const)(
      'withholds the report if the caller is %s during the last mount check',
      async (change) => {
        const { id } = await provision();
        const reader = await createTestUser('member');
        const sub = await prisma.serverSubuser.create({
          data: {
            id: newId('sub'),
            userId: reader.id,
            serverId: id,
            permissions: JSON.stringify([...grants, 'files.read']),
          },
        });
        const { MockDriver } = await import('../../orchestration/mock.js');
        let checks = 0;
        const probe = vi
          .spyOn(MockDriver.prototype, 'assertDataMount')
          .mockImplementation(async () => {
            if (++checks !== 2) return;
            if (change === 'suspended')
              await prisma.user.update({ where: { id: reader.id }, data: { suspended: true } });
            if (change === 'signed out')
              await prisma.session.updateMany({
                where: { userId: reader.id },
                data: { revokedAt: new Date() },
              });
            if (change === 'revoked') await prisma.serverSubuser.delete({ where: { id: sub.id } });
            if (change === 'moved')
              await prisma.server.update({ where: { id }, data: { status: 'starting' } });
          });
        try {
          const result = await compare(id, optedIn, authHeaders(reader));
          expect(checks).toBe(2);
          expect(result.statusCode).toBe(change === 'moved' ? 409 : 403);
          expect(result.body).not.toMatch(/localConfig|configPlan|hashedBytes/);
        } finally {
          probe.mockRestore();
        }
      },
    );

    it('checks again after downloading and refuses a revoked collaborator', async () => {
      const { id } = await provision();
      const reader = await createTestUser('member');
      const sub = await prisma.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: id,
          userId: reader.id,
          permissions: JSON.stringify([...grants, 'files.read']),
        },
      });
      fetchFile = async (body) => {
        if (body === proposed)
          await prisma.serverSubuser.update({
            where: { id: sub.id },
            data: { permissions: JSON.stringify(grants) },
          });
        return file(body);
      };
      const result = await compare(id, optedIn, authHeaders(reader));
      expect(result.statusCode, result.body).toBe(403);
      expect(result.body).not.toMatch(/localConfig|configPlan/);
      expect(downloads).toHaveLength(2);
    });
  });

  it('reports same-name JAR changes and bundled settings risk without returning values', async () => {
    const { id } = await configured();
    const first = indexArchive(
      [shared],
      [['overrides/server.properties', Buffer.from('old-private-value')]],
    );
    const second = indexArchive(
      [{ ...shared, hashes: { sha1: 'f'.repeat(40) } }],
      [['server-overrides/server.properties', Buffer.from('new-private-value')]],
    );
    rows = [published(old, first), published(next, second)];
    fetchFile = (body) => file(body === current ? first : second);
    const result = await compare(id, { currentSize: first.length, targetSize: second.length });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      reusedJars: { count: 1, paths: ['mods/shared.jar'] },
      serverProperties: 'changed',
    });
    expect(result.body).not.toMatch(/private-value|sha1|configPlan|example.invalid/);
  });

  it('compares effective server overrides and loader versions without exposing private file contents', async () => {
    const { id } = await configured();
    const first = indexArchive(
      [shared],
      [
        ['overrides/config/difficulty.txt', Buffer.from('easy')],
        ['server-overrides/before.txt', Buffer.from('A')],
        ['client-overrides/private-client-key.txt', Buffer.from('hidden')],
        ['overrides/fixed.txt', Buffer.from('keep')],
      ],
    );
    const second = indexArchive(
      [shared],
      [
        ['server-overrides/config/difficulty.txt', Buffer.from('hard')],
        ['overrides/config/difficulty.txt', Buffer.from('easy')],
        ['overrides/fixed.txt', Buffer.from('keep')],
        ['server-overrides/after.txt', Buffer.from('BC')],
      ],
      '0.17.1',
    );
    rows = [published(old, first), published(next, second)];
    fetchFile = (body) => file(body === current ? first : second);
    const result = await compare(id, { currentSize: first.length, targetSize: second.length });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      loaderVersions: { current: '0.16.0', target: '0.17.1' },
      unchanged: 1,
      overrides: {
        current: { count: 3, bytes: 9 },
        target: { count: 3, bytes: 10 },
        removed: { count: 1, paths: ['before.txt'] },
        changed: { count: 1, paths: ['config/difficulty.txt'] },
        added: { count: 1, paths: ['after.txt'] },
        unchanged: 1,
      },
    });
    expect(result.body).not.toMatch(/private-client-key|hidden|easy|hard|keep/);
    expect(downloads).toHaveLength(2);
  });

  it('keeps the index and loader comparison when an override path is ambiguous', async () => {
    const { id } = await configured();
    const ambiguous = indexArchive(
      [shared],
      [
        ['overrides/config/do-not-return.txt', Buffer.from('private-one')],
        ['overrides/config/do-not-return.txt', Buffer.from('private-two')],
      ],
      '0.17.2',
    );
    rows = [published(old, current), published(next, ambiguous)];
    fetchFile = (body) => file(body === current ? current : ambiguous);
    const result = await compare(id, { targetSize: ambiguous.length });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      loaderVersions: { current: '0.16.0', target: '0.17.2' },
      unchanged: 1,
      removed: { count: 2 },
      overrides: null,
    });
    expect(result.body).not.toMatch(/do-not-return|private-one|private-two/);
  });

  it('allows one comparison per server, streams archives in order and releases failed jobs', async () => {
    const { id } = await configured();
    const held = new Deferred<void>();
    fetchFile = (bytes) =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(bytes.subarray(0, 8));
            await held.promise;
            controller.close();
          },
        }),
      );
    const pending = compare(id);
    try {
      await vi.waitFor(() => expect(downloads).toHaveLength(1), { timeout: 5000 });
      expect((await compare(id)).statusCode).toBe(429);
      expect(downloads).toHaveLength(1);
    } finally {
      held.resolve();
      const result = await pending;
      expect(result.statusCode, result.body).toBe(503);
    }
    expect(downloads).toHaveLength(1);
    fetchFile = file;
    expect((await compare(id)).statusCode).toBe(200);
  });

  it('discards a comparison if another operator repins during the second download', async () => {
    const { id } = await configured();
    const resume = new Deferred<void>();
    fetchFile = async (bytes) => {
      if (bytes === proposed) await resume.promise;
      return file(bytes);
    };
    const pending = compare(id);
    try {
      await vi.waitFor(() => expect(downloads).toHaveLength(2), { timeout: 5000 });
      const changed = await pin(id);
      expect(changed.statusCode, changed.body).toBe(200);
    } finally {
      resume.resolve();
    }
    const response = await pending;
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.message).toMatch(/settings changed/i);
    expect(response.body).not.toMatch(/loaderVersions|overrides|"gone"/);
    expect((await check(id)).json().current.id).toBe(next.id);
  });
});

describe('daily Modrinth checks', () => {
  // Each case models one independent operator. Keep the actual per-address
  // request budget intact within the case, including repeated edits.
  let client = 0;
  beforeEach(() => {
    client++;
  });
  const address = () => '192.0.2.' + (100 + client);
  const selected = {
    projectId: project.id,
    versionId: old.id,
    gameVersion: '1.21.1',
    loader: 'fabric',
  };
  const get = (id: string, auth = headers) =>
    app.inject({
      url: servers + '/' + id + '/modpack/watch',
      headers: auth,
      remoteAddress: address(),
    });
  const put = (
    id: string,
    enabled: boolean,
    expectedRevision: string | null = null,
    auth = headers,
    config = selected,
  ) =>
    app.inject({
      method: 'PUT',
      url: servers + '/' + id + '/modpack/watch',
      headers: auth,
      remoteAddress: address(),
      payload: { enabled, expectedRevision, ...(enabled && { pin: config }) },
    });
  async function enable(id: string, auth = headers) {
    const response = await put(id, true, null, auth);
    expect(response.statusCode, response.body).toBe(200);
    return modpackWatchSchema.parse(response.json());
  }
  const tick = () => checkDueModpacks(app.log, new AbortController().signal);
  afterEach(async () => {
    await stopModpackChecks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('bounds repeated watch reads from one address without registry traffic', async () => {
    const { id } = await configured();
    for (let i = 0; i < 40; i++) expect((await get(id)).statusCode).toBe(200);
    expect((await get(id)).statusCode).toBe(429);
    expect(requests).toHaveLength(0);
  });

  it('is off by default and never sends the registry private data or performs an upgrade', async () => {
    const { id } = await configured();
    const original = await prisma.server.findUniqueOrThrow({ where: { id } });
    const response = await get(id);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      state: 'off',
      status: null,
      pin: selected,
      revision: null,
    });
    const writes = vi.spyOn(prisma, '$transaction');
    await tick();
    expect(writes).not.toHaveBeenCalled();
    expect(
      (await put(id, true, null, headers, { ...selected, versionId: next.id })).statusCode,
    ).toBe(409);
    const initial = await enable(id);
    expect(initial).toMatchObject({ state: 'on', status: null, summary: null });
    expect(initial.revision).toBeTruthy();
    expect(requests).toHaveLength(0);
    const before = Date.now();
    await Promise.all([tick(), tick()]);
    const result = await get(id);
    expect(result.json()).toMatchObject({
      state: 'on',
      status: 'ok',
      revision: initial.revision,
      summary: {
        project: { id: project.id, title: project.title },
        current: { id: old.id, versionNumber: '1.0' },
        update: { id: next.id, versionNumber: '1.1' },
      },
    });
    expect(result.body).not.toMatch(/actorId|ownerId|private|icon_url|\.mrpack|RCON/);
    expect(Date.parse(result.json().checkedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(result.json().nextCheckAt) - Date.parse(result.json().checkedAt)).toBe(
      86_400_000,
    );
    const cached = await cachedModpackWatches(
      [id],
      await app.verifySocketToken(owner.accessToken),
      app.log,
    );
    expect(cached.get(id)).toEqual(result.json());
    await tick();
    expect(requests.map((url) => url.pathname).sort()).toEqual([
      '/v2/project/Pack1234',
      '/v2/project/Pack1234/version',
    ]);
    expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toEqual(original);
    const audit = await prisma.auditLog.findMany({
      where: { targetId: id, action: 'server.updated' },
    });
    expect(audit.some((row) => row.metadata?.includes('modpackWatch'))).toBe(true);
    const disabled = await put(id, false, initial.revision);
    expect(disabled.json()).toMatchObject({ state: 'off', status: null, summary: null });
    expect((await put(id, true, null)).statusCode).toBe(409);
    expect((await put(id, false, initial.revision)).statusCode).toBe(409);
    expect(await prisma.modpackWatch.findUniqueOrThrow({ where: { serverId: id } })).toMatchObject({
      actorId: null,
      ownerId: null,
      summary: null,
      projectId: null,
      checkedAt: null,
      nextCheckAt: null,
    });
  });

  it('shows only local, current watch status to owners and administrators on a polled page', async () => {
    const { id } = await configured();
    const member = await createTestUser('member');
    await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId: id,
        userId: member.id,
        permissions: JSON.stringify(SERVER_PERMISSIONS),
      },
    });
    const listed = async (auth = headers) => {
      const list = await app.inject({ url: servers, headers: auth });
      expect(list.statusCode).toBe(200);
      expect(list.headers['cache-control']).toContain('no-store');
      return list.json().data.find((item: { id: string }) => item.id === id);
    };
    expect(await listed()).not.toHaveProperty('modpackWatch');
    const consent = await enable(id);
    expect((await listed()).modpackWatch).toEqual({ status: 'waiting', checkedAt: null });
    expect(requests).toHaveLength(0);
    await tick();
    const full = (await get(id)).json();
    const ready = { status: 'update', checkedAt: full.checkedAt };
    expect(full.checkedAt).not.toBeNull();
    const admin = authHeaders(await createTestUser('admin'));
    const apiKey = await key([]);
    const transactions = vi.spyOn(prisma, '$transaction');
    expect((await listed()).modpackWatch).toEqual(ready);
    expect((await listed(admin)).modpackWatch).toEqual(ready);
    expect(await listed(authHeaders(member))).not.toHaveProperty('modpackWatch');
    expect(await listed(apiKey)).not.toHaveProperty('modpackWatch');
    expect(transactions).not.toHaveBeenCalled();
    transactions.mockRestore();
    const row = await prisma.server.findUniqueOrThrow({ where: { id } });
    const auth = await app.verifySocketToken(owner.accessToken);
    for (const oldRow of [
      { ...row, variables: '{}' },
      { ...row, ownerId: member.id },
      { ...row, blueprintKey: 'minecraft-bedrock' },
    ]) {
      expect((await listWatchBadges([oldRow], auth, app.log)).size).toBe(0);
    }
    expect((await put(id, false, consent.revision)).statusCode).toBe(200);
    expect(await listed()).not.toHaveProperty('modpackWatch');
    expect(requests).toHaveLength(2);
  });

  it('permits the server owner and administrators but no subusers or API keys', async () => {
    const { id } = await configured();
    const member = await createTestUser('member');
    await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId: id,
        userId: member.id,
        permissions: JSON.stringify(SERVER_PERMISSIONS),
      },
    });
    for (const auth of [authHeaders(member), await key([])]) {
      expect((await get(id, auth)).statusCode).toBe(403);
      expect((await put(id, true, null, auth)).statusCode).toBe(403);
    }
    expect(
      (await cachedModpackWatches([id], await app.verifySocketToken(member.accessToken), app.log))
        .size,
    ).toBe(0);
    await prisma.server.update({ where: { id }, data: { ownerId: member.id } });
    await enable(id, authHeaders(member));
    expect((await get(id, authHeaders(await createTestUser('admin')))).json().state).toBe('on');
    expect(requests).toHaveLength(0);
  });

  it('requires a canonical pin and never inherits consent across staging even when reverted', async () => {
    const { id } = await configured();
    const initial = await enable(id);
    const result = await pin(id);
    expect(result.statusCode, result.body).toBe(200);
    expect((await get(id)).json()).toMatchObject({ state: 'off', pin: { versionId: next.id } });
    expect(
      (await pin(id, { projectId: project.id, expectedVersion: next.id, versionId: old.id }))
        .statusCode,
    ).toBe(200);
    expect((await get(id)).json()).toMatchObject({ state: 'off', pin: { versionId: old.id } });
    expect((await put(id, true, initial.revision)).statusCode).toBe(409);
    requests.length = 0;
    const server = await prisma.server.findUniqueOrThrow({ where: { id } });
    for (const edit of [
      { MODRINTH_MODPACK: project.slug },
      { MODRINTH_VERSION: '' },
      { MODRINTH_LOADER: '' },
      { VERSION: 'LATEST' },
      { TYPE: 'PAPER' },
    ]) {
      await prisma.server.update({
        where: { id },
        data: { variables: JSON.stringify({ ...JSON.parse(server.variables), ...edit }) },
      });
      const saved = (await get(id)).json();
      expect(saved).toMatchObject({ state: 'unsupported', pin: null, summary: null });
      expect((await put(id, true, saved.revision)).statusCode).toBe(409);
    }
    await tick();
    expect(requests).toHaveLength(0);
  });

  it('batches 24 due servers per project and advances the oldest waiting pin on the next pass', async () => {
    const { id } = await configured();
    await enable(id);
    const base = await prisma.server.findUniqueOrThrow({ where: { id } });
    const watch = await prisma.modpackWatch.findUniqueOrThrow({ where: { serverId: id } });
    for (let i = 0; i < 24; i++) {
      const serverId = newId('srv');
      await prisma.server.create({ data: { ...base, id: serverId } });
      await prisma.modpackWatch.create({ data: { ...watch, serverId, revision: randomUUID() } });
    }
    await tick();
    expect(requests).toHaveLength(2);
    expect(await prisma.modpackWatch.count({ where: { status: 'ok' } })).toBe(24);
    await tick();
    expect(requests).toHaveLength(4);
    expect(await prisma.modpackWatch.count({ where: { status: 'ok' } })).toBe(25);
  });

  it('rechecks every physical request after a retry wait and after a grant change', async () => {
    const { id } = await configured();
    const watch = await enable(id);
    const first = new Deferred<void>(),
      resume = new Deferred<void>();
    let calls = 0;
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit) => {
      expect(opts.redirect).toBe('error');
      calls++;
      if (calls === 2) first.resolve();
      await resume.promise;
      return new Response('provider detail', { status: 503 });
    });
    const run = tick();
    await first.promise;
    expect((await put(id, false, watch.revision)).statusCode).toBe(200);
    resume.resolve();
    await run;
    expect(calls).toBe(2);
    expect((await get(id)).json()).toMatchObject({ state: 'off', status: null, summary: null });
  });

  it.each(['disabled', 'suspended', 'demoted', 'transferred', 'pin'] as const)(
    'discards late registry reports after %s',
    async (mode) => {
      const { id } = await configured();
      const admin = await createTestUser('admin');
      const watch = await enable(id, authHeaders(admin));
      const first = new Deferred<void>(),
        resume = new Deferred<void>();
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/version')) {
          first.resolve();
          await resume.promise;
        }
        return fetchRegistry(url);
      });
      const run = tick();
      await first.promise;
      if (mode === 'disabled') {
        const response = await put(id, false, watch.revision);
        const renewed = await put(id, true, response.json().revision);
        expect(renewed.statusCode, renewed.body).toBe(200);
      } else if (mode === 'demoted')
        await prisma.user.update({ where: { id: admin.id }, data: { role: 'member' } });
      else
        await prisma.server.update({
          where: { id },
          data:
            mode === 'transferred'
              ? { ownerId: admin.id }
              : mode === 'pin'
                ? { variables: '{}' }
                : { suspended: true },
        });
      resume.resolve();
      await run;
      const record = await prisma.modpackWatch.findUniqueOrThrow({ where: { serverId: id } });
      expect(record.summary).toBeNull();
      expect(record.status).toBeNull();
      expect(record.nextCheckAt === null).toBe(mode !== 'disabled');
      expect((await get(id)).body).not.toContain(project.title);
    },
  );

  it.each(['demote', 'suspend'] as const)(
    'pauses authorization on %s even when reversed between provider checks',
    async (change) => {
      const { id } = await configured();
      const actor = await createTestUser('admin');
      const enabled = await enable(id, authHeaders(actor));
      const edit = async (payload: Record<string, unknown>) => {
        const response = await app.inject({
          method: 'PATCH',
          url: API_PREFIX + '/users/' + actor.id,
          headers,
          payload,
        });
        expect(response.statusCode, response.body).toBe(200);
      };
      await edit(change === 'demote' ? { role: 'member' } : { suspended: true });
      await edit(change === 'demote' ? { role: 'admin' } : { suspended: false });
      const paused = modpackWatchSchema.parse((await get(id)).json());
      expect(paused).toMatchObject({ state: 'paused', checkedAt: null, summary: null });
      expect(paused.revision).not.toBe(enabled.revision);
      await tick();
      expect(requests).toHaveLength(0);
      expect((await put(id, true, enabled.revision)).statusCode).toBe(409);
      expect((await put(id, true, paused.revision)).statusCode).toBe(200);
    },
  );

  it('never contacts the provider for suspended consent and requires a fresh decision to resume', async () => {
    const { id } = await configured();
    const enabled = await enable(id);
    await prisma.server.update({ where: { id }, data: { suspended: true } });
    await tick();
    await prisma.server.update({ where: { id }, data: { suspended: false } });
    const paused = modpackWatchSchema.parse((await get(id)).json());
    expect(paused.state).toBe('paused');
    expect(paused.revision).not.toBe(enabled.revision);
    await tick();
    expect(requests).toHaveLength(0);
    expect((await put(id, true, enabled.revision)).statusCode).toBe(409);
    expect((await put(id, true, paused.revision)).json().state).toBe('on');
    await tick();
    expect(requests).toHaveLength(2);
  });

  it('reports failed or interrupted checks without retaining provider errors or replaying', async () => {
    const { id } = await configured();
    await enable(id);
    const failed = vi.fn(async () => new Response('private provider text', { status: 404 }));
    vi.stubGlobal('fetch', failed);
    await tick();
    const response = await get(id);
    expect(response.json()).toMatchObject({ state: 'on', status: 'failed', summary: null });
    expect(response.body).not.toMatch(/private provider text|RCON_PASSWORD/);
    const calls = failed.mock.calls.length;
    await prisma.modpackWatch.update({
      where: { serverId: id },
      data: { status: 'checking', checkedAt: new Date(Date.now() - 120_000) },
    });
    await tick();
    expect(failed).toHaveBeenCalledTimes(calls);
    expect((await get(id)).json()).toMatchObject({ status: 'failed', summary: null });
  });

  it('drains an interrupted poll and never overlaps intervals or retries it on boot', async () => {
    const { id } = await configured();
    await enable(id);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      signals.push(signal);
      return new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    startModpackChecks(app.log);
    startModpackChecks(app.log);
    await vi.waitFor(() => expect(signals).toHaveLength(2), { timeout: 5000 });
    vi.advanceTimersByTime(45_000);
    await stopModpackChecks();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await tick();
    expect(signals).toHaveLength(2);
    expect((await get(id)).json()).toMatchObject({ status: 'failed', summary: null });
  });
  it('drops unavailable watches while waiting for shared catalog admission', async () => {
    const { id } = await configured();
    const watch = await enable(id);
    const slots = await Promise.all(Array.from({ length: 4 }, () => withModrinthCatalog.acquire()));
    try {
      const checked = tick();
      // Invoking the pass immediately must not authorize a delayed registry request.
      const result = await put(id, false, watch.revision);
      expect(result.statusCode, result.body).toBe(200);
      for (const release of slots) release();
      await checked;
      expect(requests).toHaveLength(0);
    } finally {
      for (const release of slots) release();
    }
  });

  it('rejects revoked browser authority on an otherwise valid cached lookup and write', async () => {
    const { id } = await configured();
    const auth = await app.verifySocketToken(owner.accessToken);
    await prisma.session.deleteMany({ where: { familyId: auth.familyId } });
    await expect(cachedModpackWatches([id], auth, app.log)).rejects.toMatchObject({
      code: 'token_expired',
    });
    await expect(
      setWatch(
        id,
        { enabled: true, expectedRevision: null, pin: { ...selected, loader: 'fabric' } },
        auth,
        app.log,
      ),
    ).rejects.toMatchObject({ code: 'token_expired' });
    expect(await prisma.modpackWatch.count()).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it('bounds provider labels, drops extraneous fields and rejects a mismatched current ID', () => {
    const targetPin = { ...selected, loader: 'fabric' as const };
    const supplied = {
      project: { id: project.id, title: '\u202e' + 'a'.repeat(500) },
      current: { id: old.id, versionNumber: '1\n2' },
      update: null,
      source: 'not retained',
    };
    const safe = watchSummary(supplied, targetPin, 'ok');
    expect(safe).toEqual({
      project: { id: project.id, title: 'a'.repeat(128) },
      current: { id: old.id, versionNumber: '1 2' },
      update: null,
    });
    expect(watchSummary(supplied, { ...targetPin, versionId: next.id }, 'ok')).toBeNull();
    expect(watchSummary(supplied, { ...targetPin, projectId: 'Else1234' }, 'ok')).toBeNull();
  });

  it.each(['incompatible', 'unknown', 'up to date'] as const)(
    'stores the current pin outcome %s without guessing an upgrade',
    async (kind) => {
      const { id } = await configured();
      await enable(id);
      rows =
        kind === 'unknown'
          ? [next]
          : kind === 'incompatible'
            ? [{ ...old, loaders: ['quilt'] }, next]
            : [old];
      await tick();
      const result = (await get(id)).json();
      expect(result.status).toBe(kind === 'up to date' ? 'ok' : kind);
      expect(result.summary?.update ?? null).toBeNull();
      expect(result.summary?.current?.id ?? null).toBe(kind === 'up to date' ? old.id : null);
    },
  );
  it.each(['deleted', 'demoted', 'transferred'] as const)(
    'reloads durable authorization after the authorizing administrator is %s between runs',
    async (mode) => {
      const { id } = await configured();
      const admin = await createTestUser('admin');
      await enable(id, authHeaders(admin));
      await tick();
      expect((await get(id)).json().status).toBe('ok');
      requests.length = 0;
      await prisma.modpackWatch.update({
        where: { serverId: id },
        data: { nextCheckAt: new Date(0) },
      });
      if (mode === 'deleted') await prisma.user.delete({ where: { id: admin.id } });
      if (mode === 'demoted')
        await prisma.user.update({ where: { id: admin.id }, data: { role: 'member' } });
      if (mode === 'transferred')
        await prisma.server.update({ where: { id }, data: { ownerId: admin.id } });
      startModpackChecks(app.log);
      if (mode !== 'deleted')
        await vi.waitFor(
          async () =>
            expect(
              (await prisma.modpackWatch.findUniqueOrThrow({ where: { serverId: id } }))
                .nextCheckAt,
            ).toBeNull(),
          { timeout: 5000 },
        );
      await stopModpackChecks();
      expect(requests).toHaveLength(0);
      expect((await get(id)).json()).toMatchObject({
        state: mode === 'demoted' ? 'paused' : 'off',
        summary: null,
        nextCheckAt: null,
        status: null,
      });
      if (mode === 'deleted') expect(await prisma.modpackWatch.count()).toBe(0);
    },
  );

  it('lets an older project through a backlog and never replays missed days', async () => {
    const { id } = await configured();
    await enable(id);
    const base = await prisma.server.findUniqueOrThrow({ where: { id } });
    const watch = await prisma.modpackWatch.findUniqueOrThrow({ where: { serverId: id } });
    const other = newId('srv');
    const earlier = new Date(0);
    await prisma.server.create({
      data: {
        ...base,
        id: other,
        variables: JSON.stringify({ ...JSON.parse(base.variables), MODRINTH_MODPACK: 'Pack9999' }),
      },
    });
    await prisma.modpackWatch.create({
      data: {
        ...watch,
        serverId: other,
        projectId: 'Pack9999',
        nextCheckAt: earlier,
        revision: randomUUID(),
      },
    });
    await tick();
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((u) => u.pathname.includes('Pack9999'))).toBe(true);
    expect((await get(other)).json().status).toBe('failed');
    requests.length = 0;
    await tick();
    await tick();
    expect(requests).toHaveLength(2);
    expect(requests.every((u) => u.pathname.includes(project.id))).toBe(true);
    expect((await get(id)).json().status).toBe('ok');
  });
  it('joins the sibling transport before completing a failed check', async () => {
    const { id } = await configured();
    await enable(id);
    const both = new Deferred<void>(),
      aborted = new Deferred<void>(),
      release = new Deferred<void>();
    let calls = 0;
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      if (++calls === 1) {
        await both.promise;
        return new Response('missing', { status: 404 });
      }
      both.resolve();
      return new Promise<Response>((_, reject) => {
        options.signal!.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            void release.promise.then(() => reject(options.signal!.reason));
          },
          { once: true },
        );
      });
    });
    let done = false;
    const run = tick().then(() => {
      done = true;
    });
    try {
      await aborted.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(done).toBe(false);
    } finally {
      release.resolve();
    }
    await run;
    expect(calls).toBe(2);
    expect((await get(id)).json()).toMatchObject({ status: 'failed', summary: null });
  });
});
