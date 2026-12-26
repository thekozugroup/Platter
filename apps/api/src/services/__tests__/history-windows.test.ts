import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, expect, it } from 'vitest';

const workdir = await mkdtemp(path.join(tmpdir(), 'platter-history-'));
const dir = path.join(workdir, 'data');
process.env['NODE_ENV'] = 'test';
process.env['DATA_DIR'] = dir;
const series = await import('../timeseries.js');
const minute = 60_000;
const hour = 60 * minute;
const base = Date.UTC(2031, 2, 3, 0, 0, 0);
const date = (offset = 0) => new Date(base + offset);

afterEach(async () => {
  series.resetTimeseriesState();
  await rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
});

it('keeps recent readings in six-hour and weekly charts before the first rollup', async () => {
  series.recordSample('alpha', 'cpu', 10, date());
  series.recordSample('alpha', 'cpu', 30, date(9_000));
  series.recordSample('alpha', 'cpu', 80, date(50_000));
  series.recordSample('alpha', 'memory', 777, date(56_000));
  series.recordSample('other', 'cpu', 777, date());
  await series.flushSamples();
  for (const tier of ['1m', '5m'] as const) {
    expect(await series.querySeries('alpha', 'cpu', date(), date(minute), tier)).toEqual([
      { timestamp: date().toISOString(), avg: 40, min: 10, max: 80, samples: 3 },
    ]);
  }
  expect(await series.querySeries('alpha', 'cpu', date(), date(minute), 'raw')).toHaveLength(2);
});

it('merges a bucket split across storage tiers exactly once, including late samples', async () => {
  series.recordSample('alpha', 'cpu', 5, date());
  series.recordSample('alpha', 'cpu', 7, date(1_000));
  series.recordSample('alpha', 'cpu', 12, date(40_000));
  series.recordSample('alpha', 'cpu', 16, date(3 * minute));
  await series.flushSamples();
  const check = async () => {
    expect(await series.querySeries('alpha', 'cpu', date(), date(5 * minute), '5m')).toEqual([
      { timestamp: date().toISOString(), avg: 10, min: 5, max: 16, samples: 4 },
    ]);
  };
  await series.pruneOldSamples(date(3 * hour + 25_000));
  await check();
  await series.pruneOldSamples(date(48 * hour + minute));
  await check();
  series.recordSample('alpha', 'cpu', 60, date(40_000));
  await series.flushSamples();
  for (const now of [48 * hour + minute, 49 * hour, 49 * hour]) {
    await series.pruneOldSamples(date(now));
    expect(await series.querySeries('alpha', 'cpu', date(), date(5 * minute), '5m')).toEqual([
      { timestamp: date().toISOString(), avg: 20, min: 5, max: 60, samples: 5 },
    ]);
  }
  expect(await series.querySeries('alpha', 'cpu', date(), date(5 * minute), '1m')).toEqual([]);
});

it('honours inclusive source bucket bounds on partially covered minutes', async () => {
  for (const at of [0, 10_000, 20_000, 30_000, 40_000, 50_000])
    series.recordSample('a', 'cpu', at / 1000, date(at));
  await series.flushSamples();
  const result = await series.querySeries('a', 'cpu', date(9_500), date(30_000), '1m');
  expect(result).toEqual([
    { timestamp: date(10_000).toISOString(), avg: 20, min: 10, max: 30, samples: 3 },
  ]);
});

it('keeps pending samples through a failed open and ignores invalid clocks', async () => {
  await writeFile(dir, 'unavailable');
  series.recordSample('a', 'cpu', 99, new Date(Number.NaN));
  series.recordSample('a', 'cpu', 20, date());
  await expect(series.flushSamples()).rejects.toThrow();
  await rm(dir);
  await mkdir(dir);
  await series.flushSamples();
  expect(await series.querySeries('a', 'cpu', date(), date(minute), 'raw')).toMatchObject([
    { avg: 20, samples: 1 },
  ]);
});

it('yields across a large backlog and resumes after maintenance stops without double counting', async () => {
  // Enough raw samples to interrupt a sweep between two writes to the same minute.
  for (let i = 0; i < 3000; i++) series.recordSample('a', 'memory', i, date(i * 10_000));
  await series.flushSamples();
  const now = date(15 * hour);
  const partial = series.pruneOldSamples(now);
  series.stopTimeseriesMaintenance();
  const first = await partial;
  expect(first.rolledToMinute).toBeGreaterThan(0);
  expect(first.rolledToMinute).toBeLessThan(3000);
  const mixed = await series.querySeries('a', 'memory', date(), now, '1m');
  expect(mixed).toHaveLength(500);
  expect(mixed.every((point, index) => point.samples === 6 && point.avg === index * 6 + 2.5)).toBe(
    true,
  );
  const next = await series.pruneOldSamples(now);
  expect(next.rolledToMinute + first.rolledToMinute).toBe(3000);
  expect(await series.querySeries('a', 'memory', date(), now, '1m')).toEqual(mixed);
  expect((await series.pruneOldSamples(now)).rolledToMinute).toBe(0);
});

it('rolls back both halves of a failed tier conversion', async () => {
  series.recordSample('a', 'cpu', 12, date());
  await series.flushSamples();
  const connection = new DatabaseSync(path.join(dir, 'metrics.db'));
  try {
    connection.exec(`CREATE TRIGGER unavailable BEFORE DELETE ON samples
      BEGIN SELECT RAISE(ABORT, 'retention failed'); END`);
    await expect(series.pruneOldSamples(date(4 * hour))).rejects.toThrow('retention failed');
    expect(await series.querySeries('a', 'cpu', date(), date(minute), 'raw')).toMatchObject([
      { samples: 1 },
    ]);
    expect(await series.querySeries('a', 'cpu', date(), date(minute), '1m')).toMatchObject([
      { samples: 1 },
    ]);
    connection.exec('DROP TRIGGER unavailable');
    expect(await series.pruneOldSamples(date(4 * hour))).toMatchObject({ rolledToMinute: 1 });
    expect(await series.querySeries('a', 'cpu', date(), date(minute), '1m')).toMatchObject([
      { samples: 1 },
    ]);
  } finally {
    connection.close();
  }
});

it('does not lose or duplicate a batch when a write is interrupted', async () => {
  series.recordSample('a', 'cpu', 20, date());
  await series.flushSamples();
  const connection = new DatabaseSync(path.join(dir, 'metrics.db'));
  try {
    connection.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON samples WHEN NEW.metric = 'memory'
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    series.recordSample('a', 'cpu', 30, date(1));
    series.recordSample('a', 'memory', 32, date());
    await expect(series.flushSamples()).rejects.toThrow('simulated write failure');
    connection.exec('DROP TRIGGER unavailable');
    await series.flushSamples();
    expect(await series.querySeries('a', 'cpu', date(), date(minute), 'raw')).toMatchObject([
      { avg: 25, samples: 2 },
    ]);
    expect(await series.querySeries('a', 'memory', date(), date(minute), 'raw')).toMatchObject([
      { avg: 32, samples: 1 },
    ]);
  } finally {
    connection.close();
  }
});
