import { ChildProcess } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runNative } from '../native.js';

const search = JSON.stringify({
  op: 'search',
  response: { hits: [], offset: 0, limit: 1, total_hits: 0 },
});

describe('read-only native requests', () => {
  it('stops a cancelled read and waits for close before returning its slot', async () => {
    const kill = vi.spyOn(ChildProcess.prototype, 'kill');
    try {
      const controller = new AbortController();
      const result = runNative('platter-modpacks', [search], z.unknown(), {
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      controller.abort();
      // No awaits before registration: even a very fast child's close event
      // is delivered on a later turn.
      const closed = vi.fn();
      const worker = kill.mock.contexts[0] as ChildProcess | undefined;
      worker?.once('close', closed);
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(kill).toHaveBeenCalledWith('SIGKILL');
      expect(closed).toHaveBeenCalledOnce();
    } finally {
      kill.mockRestore();
    }
  });

  it('handles pre-cancelled reads and removes the listener after success', async () => {
    const controller = new AbortController();
    const read = () =>
      runNative('platter-modpacks', [search], z.unknown(), {
        timeoutMs: 10_000,
        signal: controller.signal,
      });
    await expect(read()).resolves.toBeDefined();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    controller.abort();
    await expect(read()).rejects.toMatchObject({ name: 'AbortError' });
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
