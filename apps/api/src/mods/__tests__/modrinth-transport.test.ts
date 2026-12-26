import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createModrinthProvider, ModrinthClient } from '../modrinth.js';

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

  it.each([
    ['12', 12],
    ['Sat, 26 Dec 2026 12:00:12 GMT', 12],
    ['86400', 65],
  ] as const)(
    'honors Retry-After %s despite a late successful response',
    async (retryAfter, seconds) => {
      const now = Date.parse('Sat, 26 Dec 2026 12:00:00 GMT');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        let finish!: (response: Response) => void;
        const late = new Promise<Response>((resolve) => {
          finish = resolve;
        });
        const fetch = vi
          .fn(async () => new Response('{}'))
          .mockImplementationOnce(() => late)
          .mockImplementationOnce(
            async () => new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } }),
          );
        const client = new ModrinthClient({ fetch });
        const read = () => client.getBytes('/search', null, 10);
        const first = read();
        await expect(read()).rejects.toMatchObject({
          code: 'rate_limited',
          retryable: false,
          message: expect.stringContaining('in ' + seconds + ' seconds'),
        });
        finish(
          new Response('{}', {
            headers: { 'x-ratelimit-remaining': '299', 'x-ratelimit-reset': '0' },
          }),
        );
        await first;
        clock.mockReturnValue(now + seconds * 1000 - 1);
        await expect(read()).rejects.toMatchObject({
          code: 'rate_limited',
          message: expect.stringContaining('in 1 second.'),
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        clock.mockReturnValue(now + seconds * 1000);
        expect((await read()).toString()).toBe('{}');
        expect(fetch).toHaveBeenCalledTimes(3);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('does not invent a cooldown from a malformed Retry-After', async () => {
    const fetch = vi
      .fn(async () => new Response('{}'))
      .mockImplementationOnce(
        async () => new Response(null, { status: 429, headers: { 'retry-after': 'oops' } }),
      );
    const client = new ModrinthClient({ fetch });
    await expect(client.getBytes('/search', null, 10)).rejects.toMatchObject({
      code: 'rate_limited',
      message: expect.stringContaining('Try again shortly'),
    });
    expect(fetch).toHaveBeenCalledOnce();
    await client.getBytes('/search', null, 10);
    expect(fetch).toHaveBeenCalledTimes(2);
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

describe('Modrinth search bounds', () => {
  const query = {
    query: 'sample',
    gameVersion: null,
    projectType: null,
    serverSideOnly: true,
    loaders: [],
    categories: [],
    limit: 2,
    offset: 0,
  };
  const hit = {
    project_id: 'Mod00001',
    slug: 'fixture',
    title: 'Fixture',
    project_type: 'mod',
    versions: ['1.21.1'],
    display_categories: ['technology'],
  };

  it('preserves a full legitimate page, including a much larger total', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ hits: [hit, { ...hit, project_id: 'Mod00002' }], total_hits: 9102 }),
    );
    const provider = createModrinthProvider({ fetch });
    await expect(provider.search(query)).resolves.toMatchObject({
      hits: [
        {
          projectId: hit.project_id,
          gameVersions: hit.versions,
          categories: hit.display_categories,
        },
        { projectId: 'Mod00002' },
      ],
      total: 9102,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects pages larger than requested even if the provider reports a different limit', async () => {
    for (const [limit, count] of [
      [2, 3],
      [150, 101],
    ] as const) {
      const fetch = vi.fn(async () =>
        Response.json({ hits: Array(count).fill(hit), limit: count }),
      );
      const provider = createModrinthProvider({ fetch });
      await expect(provider.search({ ...query, limit })).rejects.toMatchObject({
        code: 'service_unavailable',
        retryable: false,
      });
      expect(fetch).toHaveBeenCalledOnce();
    }
  });

  it('bounds per-hit lists before element validation', async () => {
    for (const key of ['categories', 'display_categories', 'versions']) {
      const provider = createModrinthProvider({
        fetch: async () => Response.json({ hits: [{ ...hit, [key]: Array(4097).fill('entry') }] }),
      });
      await expect(provider.search(query)).rejects.toMatchObject({ code: 'service_unavailable' });
    }
  });

  it('cancels a search response over 2 MiB even without a length header', async () => {
    const { response, cancel } = streamResponse([
      '{"hits":[],"extra":"',
      'a'.repeat(2 * 1024 * 1024),
      '"}',
      ' ',
    ]);
    const provider = createModrinthProvider({ fetch: async () => response });
    await expect(provider.search(query)).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
