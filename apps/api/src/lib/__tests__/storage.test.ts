import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  measureDiskUsage,
  invalidateDiskUsage,
  restoreServerFiles,
  withArchiveSlot,
} from '../storage.js';
import { runNative } from '../native.js';

// The service tests exercise the real Rust binary on disk. Keep the worker
// pending here so the order of concurrent cache operations is deterministic.
vi.mock('../native.js', () => ({ runNative: vi.fn() }));
const worker = vi.mocked(runNative);
afterEach(() => {
  worker.mockReset();
  vi.restoreAllMocks();
});

describe('local disk measurement', () => {
  it('coalesces concurrent readers, reuses fresh results and expires them', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    worker.mockResolvedValueOnce({ bytes: 31 }).mockResolvedValueOnce({ bytes: 33 });
    expect(
      await Promise.all(Array.from({ length: 100 }, () => measureDiskUsage('/test/world'))),
    ).toEqual(Array(100).fill(31));
    now.mockReturnValue(9999);
    expect(await measureDiskUsage('/test/world')).toBe(31);
    expect(worker).toHaveBeenCalledTimes(1);
    now.mockReturnValue(10000);
    expect(await measureDiskUsage('/test/world')).toBe(33);
    expect(worker).toHaveBeenCalledTimes(2);
  });

  it('limits parallel scans across different servers and releases failed slots', async () => {
    const one = Promise.withResolvers<{ bytes: number }>();
    const two = Promise.withResolvers<{ bytes: number }>();
    worker
      .mockReturnValueOnce(one.promise)
      .mockReturnValueOnce(two.promise)
      .mockResolvedValueOnce({ bytes: 3 });
    const a = measureDiskUsage('/one');
    const b = measureDiskUsage('/two');
    const c = measureDiskUsage('/three');
    expect(worker).toHaveBeenCalledTimes(2);
    one.reject(new Error('missing'));
    await expect(a).rejects.toThrow('missing');
    await expect(c).resolves.toBe(3);
    two.resolve({ bytes: 2 });
    await expect(b).resolves.toBe(2);
    worker.mockResolvedValueOnce({ bytes: 1 });
    await expect(measureDiskUsage('/one')).resolves.toBe(1);
    expect(worker).toHaveBeenCalledTimes(4);
  });

  it('prevents an older scan from overwriting a fresh result', async () => {
    const old = Promise.withResolvers<{ bytes: number }>();
    worker.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ bytes: 80 });
    const first = measureDiskUsage('/replace');
    invalidateDiskUsage('/replace');
    expect(await measureDiskUsage('/replace')).toBe(80);
    old.resolve({ bytes: 25 });
    expect(await first).toBe(25);
    expect(await measureDiskUsage('/replace')).toBe(80);
    expect(worker).toHaveBeenCalledTimes(2);
  });

  it('waits for a restore without a kill timeout and invalidates even on a reported failure', async () => {
    worker
      .mockResolvedValueOnce({ bytes: 17 })
      .mockRejectedValueOnce(new Error('archive'))
      .mockResolvedValueOnce({ bytes: 23 });
    expect(await measureDiskUsage('/failed')).toBe(17);
    await expect(
      restoreServerFiles({
        root: '/failed',
        archive: '/backup.tar.gz',
        checksum: '0'.repeat(64),
        truncate: false,
        maxBytes: 1024,
      }),
    ).rejects.toThrow('archive');
    expect(worker.mock.calls[1]?.[3]).toEqual({ timeoutMs: 0 });
    expect(await measureDiskUsage('/failed')).toBe(23);
  });
});

it('limits concurrent archive I/O and rejects excess backlog before touching a game', async () => {
  const held = Promise.withResolvers<void>();
  let started = 0;
  const jobs = Array.from({ length: 34 }, () =>
    withArchiveSlot(async () => {
      started++;
      await held.promise;
    }),
  );
  expect(started).toBe(2);
  const excess = vi.fn(async () => undefined);
  await expect(withArchiveSlot(excess)).rejects.toMatchObject({ code: 'rate_limited' });
  expect(excess).not.toHaveBeenCalled();
  held.resolve();
  await Promise.all(jobs);
  expect(started).toBe(34);
  await expect(
    withArchiveSlot(async () => {
      throw new Error('interrupted');
    }),
  ).rejects.toThrow('interrupted');
  await expect(withArchiveSlot(async () => 5)).resolves.toBe(5);
});
