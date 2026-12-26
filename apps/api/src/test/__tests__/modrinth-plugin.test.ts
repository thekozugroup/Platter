import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import {
  artifact,
  members,
  project,
  searchHit,
  version,
} from '../../../../../scripts/fixtures/modrinth-plugin.mjs';
import { serverDataDir } from '../../lib/paths.js';
import { createModrinthProvider } from '../../mods/modrinth.js';
import { prisma } from '../../db.js';
import { getModProvider, modVersionSchema, resetModProviders } from '../../mods/registry.js';
import {
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
} from '../helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildTestApp();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetModProviders();
  await resetDatabase();
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

async function paperServer(remoteAddress: string) {
  const headers = authHeaders(await createTestUser());
  const created = await app.inject({
    method: 'POST',
    url: API_PREFIX + '/servers',
    headers,
    payload: {
      nodeId: await ensureTestNode(),
      name: 'Lantern',
      blueprintKey: 'minecraft-java',
      variables: { TYPE: 'PAPER', VERSION: 'LATEST', EULA: 'true' },
      limits: { memoryMb: 4096 },
      startOnCreate: false,
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const { id } = created.json<{ id: string }>();
  async function request<T = unknown>(
    method: 'POST' | 'GET' | 'DELETE',
    suffix: string,
    status: number,
    payload?: object,
  ) {
    const response = await app.inject({
      remoteAddress,
      method,
      headers,
      url: API_PREFIX + '/servers/' + id + suffix,
      ...(payload ? { payload } : {}),
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.json<T>();
  }

  return { id, request };
}

// Share the browser's upstream fixture. Here the approval gate also exercises
// the native release parser, stream integrity checks and manifest lifecycle.
it('installs the reviewed Paper plugin on retry after the CDN recovers', async () => {
  const [file] = version.files;
  let downloads = 0;
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(input);
    if (url.href === file.url) {
      downloads++;
      if (downloads === 1) return new Response('Busy', { status: 503 });
      return new Response(new Uint8Array(artifact), {
        headers: { 'content-length': String(artifact.length) },
      });
    }
    const route = url.pathname.replace(/^\/v2/, '');
    if (route === '/search')
      return Response.json({ hits: [searchHit], offset: 0, limit: 20, total_hits: 1 });
    if (route.endsWith('/members')) return Response.json(members);
    if (route === '/project/' + project.id + '/version') return Response.json([version]);
    if (route === '/version/' + version.id) return Response.json(version);
    if (route === '/project/' + project.id || route === '/project/' + project.slug)
      return Response.json(project);
    return new Response('', { status: 404 });
  });
  const { id, request } = await paperServer('192.0.2.1');
  const target = path.join(serverDataDir(id), 'plugins', file.filename);
  expect(await request('GET', '/mods?q=lantern&source=modrinth', 200)).toMatchObject({
    hits: [{ projectId: project.id }],
  });
  expect(await request('GET', '/mods/modrinth/' + project.slug, 200)).toMatchObject({
    target: 'plugins',
    compatibleVersions: [{ versionId: version.id }],
  });
  const proposed = await request<{ id: string }>('POST', '/proposals', 201, {
    source: 'modrinth',
    project: project.slug,
    rationale: 'Keep the village lit.',
  });
  const pin = {
    projectId: project.id,
    versionId: version.id,
    versionNumber: version.version_number,
  };
  expect(proposed).toMatchObject({ status: 'pending', ...pin });
  expect(downloads).toBe(0);
  await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });

  const review = '/proposals/' + proposed.id;
  await request('POST', review + '/approve', 503, {});
  expect(await request('GET', review, 200)).toMatchObject({ status: 'pending' });
  expect(await request('GET', '/mods/installed', 200)).toMatchObject({ data: [] });
  await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });

  const installed = { ...pin, target: 'plugins', filename: file.filename, ...file.hashes };
  expect(await request('POST', review + '/approve', 200, {})).toMatchObject({
    status: 'installed',
    installed: [installed],
  });
  expect((await readFile(target)).equals(artifact)).toBe(true);
  expect(downloads).toBe(2);
  expect(await request('GET', '/mods/installed', 200)).toMatchObject({ data: [installed] });
  expect(await request('GET', '/mods/updates', 200)).toMatchObject({
    data: [],
    coverage: { checked: 1, unavailable: 0, total: 1, nextCursor: null },
  });
  expect(await request('DELETE', '/mods/modrinth/' + project.id, 200)).toMatchObject(installed);
  await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('filters unknown project types and blocks direct proposal and detail lookups before resolving files', async () => {
  const { request } = await paperServer('192.0.2.4');
  const unknown = [
    { ...project, id: 'NoType01', slug: 'missing-type', project_type: undefined },
    { ...project, id: 'NewType1', slug: 'future-type', project_type: 'future' },
  ];
  // Modrinth v2 can return a plugin with the mod type. Side metadata
  // may legitimately be unknown even when a build supports the server.
  const supported = { ...project, project_type: 'mod', server_side: 'unknown' };
  const hits = [...unknown, supported].map(({ id, slug, project_type, server_side }) => ({
    ...searchHit,
    project_id: id,
    slug,
    project_type,
    server_side,
  }));
  const artifacts: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const route = new URL(input).pathname.replace(/^\/v2/, '');
    if (route === '/search')
      return Response.json({ hits, offset: 0, limit: 20, total_hits: hits.length });
    if (route.endsWith('/members')) return Response.json(members);
    const match = [...unknown, supported].find((item) => route === '/project/' + item.slug);
    if (match) return Response.json(match);
    artifacts.push(route);
    if (route === '/project/' + project.id + '/version') return Response.json([version]);
    return new Response(null, { status: 404 });
  });
  expect(await request('GET', '/mods?source=modrinth', 200)).toMatchObject({
    hits: [{ projectId: project.id, projectType: 'mod', serverSide: 'unknown' }],
  });
  for (const item of unknown) {
    await request('GET', '/mods/modrinth/' + item.slug, 409);
    await request('POST', '/proposals', 409, {
      source: 'modrinth',
      project: item.slug,
      rationale: 'Check eligibility.',
    });
  }
  expect(artifacts).toEqual([]);
  expect(await request('GET', '/mods/modrinth/' + project.slug, 200)).toMatchObject({
    target: 'plugins',
    compatibleVersions: [{ versionId: version.id }],
  });
  expect(artifacts).toEqual(['/project/' + project.id + '/version']);
});

async function seedPlugins(id: string) {
  const mods = Array.from({ length: 61 }, (_, index) => ({
    source: 'modrinth',
    projectId: 'Test' + String(index).padStart(4, '0'),
    versionId: 'Original',
    versionNumber: '1',
    title: 'Test ' + index,
    slug: 'test-' + index,
    filename: 'test-' + index + '.jar',
    target: 'plugins',
    sizeBytes: artifact.length,
    ...version.files[0].hashes,
    publishedAt: index === 1 ? null : '2026-01-01T00:00:00Z',
    installedAt: '2026-02-01T00:00:00Z',
  }));
  const folder = path.join(serverDataDir(id), '.platter');
  await mkdir(folder, { recursive: true });
  const save = () => writeFile(path.join(folder, 'mods.json'), JSON.stringify({ mods }));
  await save();
  return { mods, save };
}

it('stops a throttled page and reports a retry time instead of skipping all remaining mods', async () => {
  const { id, request } = await paperServer('192.0.2.3');
  await seedPlugins(id);
  const fetch = vi.fn(
    async () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
  );
  const client = createModrinthProvider({ fetch });
  const lookup = vi
    .spyOn(getModProvider('modrinth'), 'listVersions')
    .mockImplementation(client.listVersions);
  const check = () => request('GET', '/mods/updates', 429);
  expect(await check()).toMatchObject({
    error: { code: 'rate_limited', message: expect.stringMatching(/Try again in [0-9]+ seconds/) },
  });
  expect(lookup.mock.calls.length).toBeLessThanOrEqual(4);
  expect(lookup.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true);
  const sent = fetch.mock.calls.length;
  expect(sent).toBeGreaterThan(0);
  expect(sent).toBeLessThanOrEqual(4);
  await check();
  expect(fetch).toHaveBeenCalledTimes(sent);
});

it('can find an update after row 60 and rejects stale cursors before any further lookups', async () => {
  const { id, request } = await paperServer('192.0.2.2');
  const { mods, save } = await seedPlugins(id);
  const lookup = vi
    .spyOn(getModProvider('modrinth'), 'listVersions')
    .mockImplementation(async (projectId) => {
      if (projectId === 'Test0000') throw new Error('Project unavailable');
      // Row 1 has no baseline and its original version has been withdrawn.
      const newer = projectId === 'Test0060' || projectId === 'Test0001';
      return [
        modVersionSchema.parse({
          source: 'modrinth',
          projectId,
          versionId: newer ? 'Updated1' : 'Original',
          versionNumber: newer ? '2' : '1',
          name: 'Lantern',
          gameVersions: ['1.21.1'],
          loaders: ['paper'],
          publishedAt: newer ? '2026-03-01T00:00:00Z' : '2026-01-01T00:00:00Z',
          file: { ...version.files[0], ...version.files[0].hashes, sizeBytes: artifact.length },
        }),
      ];
    });
  const url = '/mods/updates';
  const { revision } = await request<{ revision: string }>('GET', '/mods/installed', 200);
  const first = await request<{ coverage: { nextCursor: string } }>('GET', url, 200);
  expect(first).toMatchObject({
    data: [],
    coverage: { checked: 58, unavailable: 2, total: 61, revision },
  });
  expect(lookup).toHaveBeenCalledTimes(60);
  const next = url + '?cursor=' + first.coverage.nextCursor;
  expect(await request('GET', next, 200)).toMatchObject({
    data: [{ installed: { projectId: 'Test0060' }, latest: { versionId: 'Updated1' } }],
    coverage: { checked: 1, unavailable: 0, total: 61, revision, nextCursor: null },
  });
  expect(lookup).toHaveBeenCalledTimes(61);
  await request('GET', url + '?cursor=oops', 422);
  mods.reverse();
  await save();
  await request('GET', next, 409);
  mods.reverse();
  await save();
  await prisma.server.update({
    where: { id },
    data: { variables: JSON.stringify({ TYPE: 'PAPER', VERSION: '1.21.1' }) },
  });
  await request('GET', next, 409);
  expect(lookup).toHaveBeenCalledTimes(61);

  lookup.mockImplementationOnce(async () => {
    mods.pop();
    await save();
    return [];
  });
  await request('GET', url, 409);
  // Pagination shares the existing six checks per minute rate limit.
  lookup.mockClear();
  await request('GET', url, 429);
  expect(lookup).not.toHaveBeenCalled();
});
