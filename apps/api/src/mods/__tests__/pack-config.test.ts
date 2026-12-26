import { afterEach, describe, expect, it, vi } from 'vitest';
import * as native from '../../lib/native.js';
import { configPlanSchema, checkLocalConfig } from '../pack-config.js';

const current = { size: 7, sha256: 'a'.repeat(64) };
const path = 'config/one.json';
const safe = { entries: [{ path, current }], omitted: 0 };

describe('bundled config boundary', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('checks both archive fingerprints without rewriting Unicode paths', () => {
    const plan = {
      entries: [
        { path: 'config/a server/日本.toml', current, target: { ...current, size: 0 } },
        { path: 'defaultconfigs/name.json', target: current },
      ],
      omitted: 7,
    };
    expect(configPlanSchema.parse(plan)).toEqual(plan);
  });
  it.each([
    'config',
    'config/',
    '.config/a',
    'config/.secret',
    'config/../key',
    'config/a//b',
    'config/0/.platter/vars',
    'config/one.',
    'config/name ',
    'config/\u202Esvg',
    'config/\u0000bad',
    'config/evil:thing',
    'config/a\\b.ini',
    'world/level.dat',
    'Config/game.json',
    'defaultconfigs/.test.ini',
    'config/' + 'a/'.repeat(15) + 'a',
    'config/' + 'é'.repeat(128),
    'config/' + 'a'.repeat(200) + '/' + 'a'.repeat(150),
  ])('rejects unscoped or ambiguous name %j', (name) => {
    expect(
      configPlanSchema.safeParse({ entries: [{ path: name, current }], omitted: 0 }).success,
    ).toBe(false);
  });
  it('rejects folded aliases, parent collisions, oversized plans and malformed metadata', () => {
    const plans = [
      ['config/Name.json', 'config/name.json'],
      ['config/café.yml', 'config/cafe\u0301.yml'],
      ['config/game', 'config/game/one.cfg'],
      ['config/Game/one.cfg', 'config/GAME'],
      Array.from({ length: 513 }, (_, n) => 'config/' + n),
    ].map((names) => ({ entries: names.map((name) => ({ path: name, current })), omitted: 0 }));
    for (const plan of [
      ...plans,
      { entries: [{ path }], omitted: 0 },
      { ...safe, omitted: 8192 },
      { entries: [{ path, current: { size: 1, sha256: 'z'.repeat(64) } }], omitted: 0 },
      {
        entries: [
          ...safe.entries,
          { path: 'config/two', current: { ...current, size: 256 * 1024 ** 2 } },
        ],
        omitted: 0,
      },
    ])
      expect(configPlanSchema.safeParse(plan).success).toBe(false);
  });

  it('does not publish mismatched counts, incorrect categories or unrelated paths from the worker', async () => {
    const none = { count: 0, paths: [] };
    const sample = { count: 1, paths: [path] };
    const response = {
      matchedTarget: 0,
      matchedCurrent: 0,
      pending: 0,
      omitted: 0,
      hashedBytes: 0,
      complete: true,
      missing: sample,
      conflicts: none,
      modified: none,
      removedModified: none,
      unsafe: none,
      unchecked: none,
    };
    const run = vi.spyOn(native, 'runNative');
    const signal = new AbortController().signal;
    run.mockResolvedValueOnce(response);
    expect(await checkLocalConfig('srv_checked', safe, signal)).toMatchObject({
      ...response,
      checkedAt: expect.any(String),
    });
    for (const issue of [
      { missing: { count: 1, paths: ['config/unrelated'] } },
      { missing: { count: 1, paths: [] } },
      { missing: none, modified: sample },
      { missing: none, conflicts: sample },
      { missing: none, unsafe: sample },
      { matchedCurrent: 1 },
      { omitted: 1, complete: false },
    ]) {
      run.mockResolvedValueOnce({ ...response, ...issue });
      await expect(checkLocalConfig('srv_checked', safe, signal)).rejects.toMatchObject({
        code: 'service_unavailable',
      });
    }
  });
});
