import { readFile } from 'node:fs/promises';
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
import { resetModProviders } from '../../mods/registry.js';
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
  resetModProviders();
  await resetDatabase();
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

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
  const target = path.join(serverDataDir(id), 'plugins', file.filename);
  async function request<T = unknown>(
    method: 'POST' | 'GET' | 'DELETE',
    suffix: string,
    status: number,
    payload?: object,
  ) {
    const response = await app.inject({
      method,
      headers,
      url: API_PREFIX + '/servers/' + id + suffix,
      ...(payload ? { payload } : {}),
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.json<T>();
  }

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
  expect(await request('GET', '/mods/updates', 200)).toMatchObject({ data: [] });
  expect(await request('DELETE', '/mods/modrinth/' + project.id, 200)).toMatchObject(installed);
  await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });
});
