import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { Deferred } from '../../lib/async.js';
import { closeAllQueries, tryQueryBasic, tryQueryFull } from '../query.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup }));

const options = {
  host: 'game.invalid',
  port: 25565,
  timeoutMs: 5000,
  denyLoopback: true,
};
afterAll(closeAllQueries);
afterEach(() => {
  lookup.mockReset();
});

it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
  'rejects a bridged hostname resolving to %s without sending a packet',
  async (address) => {
    lookup.mockResolvedValue({ address });
    expect(await tryQueryBasic(options)).toEqual({ ok: false, reason: 'unreachable' });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(options.host, { order: 'ipv4first' });
  },
);

it('charges DNS to the same deadline and never sends a request on a late resolution', async () => {
  const resolving = new Deferred<{ address: string }>();
  lookup.mockReturnValue(resolving.promise);
  try {
    expect(await tryQueryBasic({ ...options, timeoutMs: 100 })).toEqual({
      ok: false,
      reason: 'timeout',
    });
  } finally {
    resolving.resolve({ address: '127.0.0.1' });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

it('holds DNS slots until released, bounds the backlog and removes cancelled waiters', async () => {
  const resolving = new Deferred<{ address: string }>();
  lookup.mockReturnValue(resolving.promise);
  const active = new AbortController();
  const queued = new AbortController();
  const start = (signal: AbortSignal) => tryQueryFull({ ...options, signal });
  const first = Array.from({ length: 8 }, () => start(active.signal));
  const waiting = Array.from({ length: 16 }, () => start(queued.signal));
  try {
    expect(await tryQueryBasic(options)).toEqual({ ok: false, reason: 'unreachable' });
    active.abort();
    const cancelled = { ok: false, reason: 'timeout' };
    expect(await Promise.all(first)).toEqual(Array(8).fill(cancelled));
    expect(lookup).toHaveBeenCalledTimes(8);
    queued.abort();
    expect(await Promise.all(waiting)).toEqual(Array(16).fill(cancelled));
    const retry = tryQueryBasic(options);
    resolving.resolve({ address: '::1' });
    expect(await retry).toEqual({ ok: false, reason: 'unreachable' });
    // All sixteen queued jobs were removed before the retry reached DNS.
    expect(lookup).toHaveBeenCalledTimes(9);
  } finally {
    active.abort();
    queued.abort();
    resolving.resolve({ address: '::1' });
  }
});
