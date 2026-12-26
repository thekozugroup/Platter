import { afterEach, expect, it, vi } from 'vitest';
import { getModProvider, resetModProviders } from '../registry.js';

afterEach(() => {
  vi.unstubAllGlobals();
  resetModProviders();
});

it('keeps a bounded exact preview of a long description and reuses the project', async () => {
  const prefix = '漢字😀'.repeat(16 * 1024);
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('/members')
      ? Response.json([])
      : Response.json({
          id: 'Mod00001',
          project_type: 'mod',
          slug: 'sample',
          title: 'Large project',
          body: prefix + 'more'.repeat(256 * 1024),
        }),
  );
  vi.stubGlobal('fetch', fetch);
  const provider = getModProvider('modrinth');
  const row = await provider.getProject('sample');
  expect(row.description).toBe(prefix + '\n\n…truncated by Platter.');
  expect(await provider.getProject(row.projectId)).toBe(row);
  expect(fetch).toHaveBeenCalledTimes(2);
});
