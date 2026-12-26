import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runNative } from '../native.js';

const search = JSON.stringify({
  op: 'search',
  response: { hits: [], offset: 0, limit: 1, total_hits: 0 },
});

describe('read-only native requests', () => {
  it('preserves AbortError when the caller cancels after spawn', async () => {
    const controller = new AbortController();
    const result = runNative('platter-modpacks', [search], z.unknown(), {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('still reports protocol and output errors when a caller is connected', async () => {
    await expect(
      runNative('platter-modpacks', [search], z.never(), { timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: 'service_unavailable' });
    await expect(
      runNative('platter-modpacks', [search], z.unknown(), {
        timeoutMs: 10_000,
        maxBuffer: 1,
      }),
    ).rejects.toMatchObject({ code: 'service_unavailable' });
  });
});
