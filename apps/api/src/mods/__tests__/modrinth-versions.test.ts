import { describe, expect, it, vi } from 'vitest';
import { createModrinthProvider, withModrinthCatalog } from '../modrinth.js';
import { modVersionSchema } from '../registry.js';

// Use a real native worker and generated metadata. No JAR or network access.
const projectId = 'Project1';
function version(i: number, overrides: Record<string, unknown> = {}) {
  const id = 'V' + String(i).padStart(7, '0');
  return {
    id,
    project_id: projectId,
    name: 'Utility',
    version_number: '1.1',
    downloads: 5,
    date_published: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    version_type: 'release',
    status: 'listed',
    game_versions: ['1.21.1', '1.21.4'],
    loaders: ['paper', 'spigot'],
    dependencies: [{ project_id: 'Library1', version_id: 'Release1', dependency_type: 'required' }],
    files: [
      {
        primary: true,
        filename: 'Tool+X.jar',
        size: 100,
        hashes: { sha512: 'a'.repeat(128) },
        url: `https://cdn.modrinth.com/data/${projectId}/versions/${id}/Tool%2BX.jar`,
      },
    ],
    ...overrides,
  };
}
const reply = (body: unknown) => new Response(JSON.stringify(body));

describe('Modrinth individual releases', () => {
  it('filters, sorts and resolves a legacy baseline before limiting, preserving dependencies', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => version(i));
    rows.push(
      version(205, { status: 'unlisted' }),
      version(206, { loaders: ['forge'] }),
      version(207, { game_versions: ['1.12'] }),
      version(208, { version_type: 'future' }),
    );
    const fetch = vi.fn(async (_url: string) => reply(rows));
    const provider = createModrinthProvider({ fetch });
    const filter = { gameVersion: '1.21.4', loaders: ['paper'], installedVersionId: version(0).id };
    const versions = await provider.listVersions(projectId, filter);
    expect(versions).toHaveLength(200);
    expect(versions[0]).toMatchObject({
      versionId: version(204).id,
      projectId,
      file: { filename: 'Tool+X.jar', sizeBytes: 100, sha512: 'a'.repeat(128), sha1: null },
      dependencies: [
        { source: 'modrinth', projectId: 'Library1', versionId: 'Release1', kind: 'required' },
      ],
    });
    expect(versions.at(-1)?.versionId).toBe(version(0).id);
    expect(modVersionSchema.array().parse(versions)).toEqual(versions);
    const url = new URL(fetch.mock.calls[0]![0]);
    expect(url.pathname).toBe('/v2/project/Project1/version');
    expect(url.searchParams.get('game_versions')).toBe('["1.21.4"]');
    expect(url.searchParams.get('loaders')).toBe('["paper"]');
    const one = await provider.listVersions(projectId, { ...filter, limit: 1 });
    expect(one).toEqual([versions[0]]);
  });

  it('resolves direct project slugs and supports explicitly requested unlisted releases', async () => {
    const item = version(5, { status: 'unlisted' });
    const fetch = vi.fn(async (url: string) =>
      reply(url.endsWith('/project/utility') ? { id: projectId, slug: 'utility' } : item),
    );
    const provider = createModrinthProvider({ fetch });
    await expect(provider.getVersion(item.id, 'utility')).resolves.toMatchObject({
      projectId,
      versionId: item.id,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(provider.getVersion(item.id, null)).resolves.toMatchObject({
      projectId,
      versionId: item.id,
    });
    await expect(provider.getVersion(item.id, 'Another1')).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(provider.getVersion(version(6).id, projectId)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('rejects a malformed, mismatched or ambiguous single release', async () => {
    const entry = version(4);
    for (const data of [
      version(4, { files: [...entry.files, ...entry.files] }),
      version(4, { files: [] }),
      version(4, { status: 'draft' }),
    ]) {
      const provider = createModrinthProvider({ fetch: async () => reply(data) });
      await expect(provider.getVersion(entry.id, projectId)).rejects.toMatchObject({
        code: 'not_found',
      });
    }
    const bad = createModrinthProvider({ fetch: async () => new Response('[],"filter":{}') });
    await expect(bad.listVersions(projectId, {})).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('cancels queued requests before fetching and releases shared catalogue slots', async () => {
    const leases = await Promise.all(
      Array.from({ length: 4 }, () => withModrinthCatalog.acquire()),
    );
    const fetch = vi.fn(async () => reply([]));
    const provider = createModrinthProvider({ fetch });
    const abort = new AbortController();
    try {
      const request = provider.listVersions(projectId, {}, abort.signal);
      await new Promise((resolve) => setImmediate(resolve));
      abort.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      for (const release of leases) release();
    }
    await expect(provider.listVersions(projectId, {})).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
