import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ModrinthClient } from '../modrinth.js';

function streamResponse(parts: string[], headers?: HeadersInit) {
  const cancel = vi.fn();
  let index = 0;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        const part = parts[index++];
        if (part === undefined) controller.close();
        else controller.enqueue(Buffer.from(part));
      },
      cancel,
    }),
    { headers },
  );
  return { response, cancel };
}

describe('Modrinth transport', () => {
  it('reassembles a stream up to the byte limit, including multibyte text', async () => {
    const { response } = streamResponse(['{"a":"', 'ä', '"}']);
    const client = new ModrinthClient({ fetch: async () => response });
    expect((await client.getBytes('/search', null, 10)).toString()).toBe('{"a":"ä"}');
  });

  it.each([undefined, '1', '999'])('cancels excess data with content-length %s', async (length) => {
    const { response, cancel } = streamResponse(
      ['1234', '5', '6', '7'],
      length ? { 'content-length': length } : undefined,
    );
    const fetch = vi.fn(async () => response);
    await expect(
      new ModrinthClient({ fetch }).getBytes('/project/pack', null, 4),
    ).rejects.toMatchObject({ code: 'service_unavailable', retryable: false });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('discards upstream error bodies and does not retry an exhausted allowance', async () => {
    const cancel = vi.fn();
    const fetch = vi.fn(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          status: 429,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '55' },
        }),
    );
    const client = new ModrinthClient({ fetch });
    await expect(client.getBytes('/search', null, 10)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    await expect(client.getBytes('/search', null, 10)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('does not let an interrupted request release a different caller’s rate limit', async () => {
    const fetch = vi.fn(
      async () =>
        new Response('{}', {
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '10' },
        }),
    );
    const client = new ModrinthClient({ fetch });
    await client.getBytes('/search', null, 10);
    const first = new AbortController();
    const second = new AbortController();
    const waiting = client.getBytes('/search', null, 10, first.signal);
    first.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    const next = client.getBytes('/search', null, 10, second.signal);
    await new Promise((resolve) => setImmediate(resolve));
    second.abort();
    await expect(next).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('translates malformed payloads to an upstream failure without retrying', async () => {
    const fetch = vi.fn(async () => new Response('<html>not JSON</html>'));
    await expect(
      new ModrinthClient({ fetch }).get('/search', null, z.object({})),
    ).rejects.toMatchObject({ code: 'service_unavailable', retryable: false });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
