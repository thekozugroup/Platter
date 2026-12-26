import { afterEach, expect, it, vi } from 'vitest';
import { PlatterError, type ModpackDetail, type ModpackVersion } from '@platter/shared';
import { Deferred } from '../../lib/async.js';
import { inspectModpack } from '../../mods/modpack-catalog.js';
import { invalidatePackSummaries, packSummary } from '../pack-summaries.js';

vi.mock('../../mods/modpack-catalog.js', () => ({ inspectModpack: vi.fn() }));
const load = vi.mocked(inspectModpack);
const pack = {
  projectRef: 'Pack1234',
  currentVersion: 'Older123',
  gameVersion: '1.21.1',
  loader: 'fabric',
};
const current: ModpackVersion = {
  id: pack.currentVersion,
  name: 'Sky Islands',
  versionNumber: '1.0',
  versionType: 'release',
  datePublished: '2026-01-01T00:00:00.000Z',
  gameVersions: [pack.gameVersion],
  loaders: [pack.loader],
  size: 501,
};
const detail: ModpackDetail = {
  project: {
    id: pack.projectRef,
    title: current.name,
    slug: 'sky',
    description: '',
    url: 'https://modrinth.com/modpack/sky',
    downloads: 10,
    iconUrl: null,
    serverSide: 'optional',
  },
  versions: [current],
  current,
  update: null,
};
const check = (id: string, signal = new AbortController().signal) => packSummary(id, pack, signal);

afterEach(() => {
  invalidatePackSummaries(pack.projectRef, detail.project.id);
  load.mockReset();
  vi.restoreAllMocks();
});

it('refreshes repeated checks, expired results and different runtime settings', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  load.mockResolvedValue(detail);
  await check('a');
  clock.mockReturnValue(9999);
  await check('b');
  expect(load).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(10000);
  await check('c');
  await check('c');
  expect(load).toHaveBeenCalledTimes(3);
  for (const changed of [
    { projectRef: 'Pack1235' },
    { currentVersion: 'Newer123' },
    { gameVersion: '1.21.2' },
    { loader: 'quilt' },
  ]) {
    await packSummary('d', { ...pack, ...changed }, new AbortController().signal);
  }
  expect(load).toHaveBeenCalledTimes(7);
});

it('does not reuse unknown pins, mismatches or provider failures', async () => {
  load
    .mockResolvedValueOnce({ ...detail, current: null })
    .mockResolvedValueOnce({ ...detail, versions: [] })
    .mockRejectedValueOnce(new PlatterError('rate_limited', 'Try again in 5 seconds.'))
    .mockResolvedValueOnce(detail);
  expect((await check('a')).current).toBeNull();
  await expect(check('b')).rejects.toMatchObject({ code: 'conflict' });
  await expect(check('c')).rejects.toMatchObject({
    code: 'rate_limited',
    message: 'Try again in 5 seconds.',
  });
  expect((await check('d')).current?.id).toBe(current.id);
  expect(load).toHaveBeenCalledTimes(4);
});

it('shares a lookup across callers while letting each cancel independently', async () => {
  const hold = new Deferred<ModpackDetail>();
  load.mockReturnValueOnce(hold.promise);
  const first = new AbortController();
  await expect(check('stopped', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(load).not.toHaveBeenCalled();
  const cancelled = expect(check('a', first.signal)).rejects.toMatchObject({ name: 'AbortError' });
  const second = check('b');
  const duplicate = check('b');
  first.abort();
  await cancelled;
  expect(load.mock.calls[0]?.[1]?.aborted).toBe(false);
  hold.resolve(detail);
  expect(await second).toEqual(await duplicate);
  expect(load).toHaveBeenCalledTimes(1);
});

it('detaches a cancelled job before immediate retry and ignores a late completion', async () => {
  const hold = new Deferred<ModpackDetail>();
  load.mockReturnValueOnce(hold.promise).mockResolvedValueOnce(detail);
  const first = new AbortController();
  const cancelled = expect(check('a', first.signal)).rejects.toMatchObject({ name: 'AbortError' });
  first.abort();
  const retry = check('a');
  expect(load.mock.calls[0]?.[1]?.aborted).toBe(true);
  await cancelled;
  await retry;
  hold.resolve({ ...detail, update: { ...current, id: 'Newer123' } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await check('b')).update).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
});

it('bounds both duplicate readers and retained successful summaries', async () => {
  load.mockResolvedValue(detail);
  const page = Array.from({ length: 24 }, (_, i) => check(String(i)));
  await expect(check('extra')).rejects.toMatchObject({ code: 'rate_limited' });
  await Promise.all(page);
  expect(load).toHaveBeenCalledTimes(1);
  await check('next');
  expect(load).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 64; i++) {
    await packSummary('a', { ...pack, projectRef: 'pack-' + i }, new AbortController().signal);
  }
  await check('fresh');
  expect(load).toHaveBeenCalledTimes(67);
});
