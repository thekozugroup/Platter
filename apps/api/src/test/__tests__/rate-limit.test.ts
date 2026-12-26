import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { prisma } from '../../db.js';
import { rateLimitKey } from '../../plugins/security.js';
import { REFRESH_COOKIE_NAME } from '../../plugins/auth.js';
import { buildTestApp, closeTestHarness, createTestUser, resetDatabase } from '../helpers.js';

/**
 * The rate limiter's bucket key.
 *
 * The regression this file exists for: the key used to be derived from the *unverified*
 * `X-API-Key` header, so a client that sent a different junk value on every request got a
 * fresh, empty bucket every time. That is not a small leak — the same limiter carries the
 * login budget (`AUTH_RATE_LIMIT`), the key-minting budget (`SENSITIVE_RATE_LIMIT`) and the
 * global flood ceiling, on a service that holds the Docker socket.
 */

let app: FastifyInstance;

beforeAll(async () => {
  await resetDatabase();
  // A dedicated instance: the limiter's store is per-app, and sharing one with another
  // suite would make this file's counts depend on what ran before it.
  app = await buildTestApp();
});

afterEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

function request(index: number): Promise<{ statusCode: number }> {
  return app.inject({
    method: 'POST',
    url: `${API_PREFIX}/auth/login`,
    // A different unverified key on every attempt: the exact bypass.
    headers: { 'x-api-key': `plt_bogus${index}.${'a'.repeat(32)}` },
    payload: { email: 'nobody@example.test', password: 'not-the-password' },
  });
}

describe('rate limit bucket key', () => {
  it('is not derived from any header the client controls', () => {
    const headerless = rateLimitKey({ ip: '203.0.113.9', headers: {} } as never);
    const forged = rateLimitKey({
      ip: '203.0.113.9',
      headers: { 'x-api-key': 'plt_forged.aaaaaaaa' },
    } as never);
    expect(forged).toBe(headerless);
    expect(headerless).toContain('203.0.113.9');
  });

  it('restores a busy browser across repeated reloads and still caps requests per address', async () => {
    const owner = await createTestUser();
    let { token } = await app.issueRefreshToken(owner);
    const restore = (cookie?: string) =>
      app.inject({
        method: 'POST',
        url: API_PREFIX + '/auth/refresh',
        remoteAddress: '192.0.2.12',
        ...(cookie ? { cookies: { [REFRESH_COOKIE_NAME]: cookie } } : {}),
      });
    // A cold load checks once before signing in. More tabs on the same LAN
    // share the egress address. None has supplied a bad credential.
    for (let index = 0; index < 6; index++) expect((await restore()).statusCode).toBe(401);
    for (let index = 0; index < 24; index++) {
      const response = await restore(token);
      expect(response.statusCode).toBe(200);
      token = response.cookies.find((cookie) => cookie.name === REFRESH_COOKIE_NAME)!.value;
    }
    const throttled = await restore(token);
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers['retry-after']).toBeDefined();
    expect(throttled.cookies).toHaveLength(0);
    expect(await prisma.session.count({ where: { userId: owner.id, revokedAt: null } })).toBe(2);
  });

  it('rotates ten independent logins concurrently without losing a database write', async () => {
    const owner = await createTestUser();
    const cookies = [];
    for (let i = 0; i < 10; i++) cookies.push(await app.issueRefreshToken(owner));
    const replies = await Promise.all(
      cookies.map(({ token }) =>
        app.inject({
          method: 'POST',
          remoteAddress: '192.0.2.18',
          url: API_PREFIX + '/auth/refresh',
          cookies: { [REFRESH_COOKIE_NAME]: token },
        }),
      ),
    );
    expect(replies.map((r) => r.statusCode)).toEqual(cookies.map(() => 200));
    expect(await prisma.session.count({ where: { userId: owner.id, revokedAt: null } })).toBe(11);
  });

  it('still caps unsuccessful cookie checks at ten per address, even in parallel', async () => {
    const request = (index: number) =>
      app.inject({
        method: 'POST',
        remoteAddress: '192.0.2.14',
        url: API_PREFIX + '/auth/refresh',
        cookies: { [REFRESH_COOKIE_NAME]: 'missing-cookie-' + index },
      });
    const replies = await Promise.all(Array.from({ length: 15 }, (_, index) => request(index)));
    expect(replies.map((response) => response.statusCode).sort()).toEqual([
      ...Array.from({ length: 10 }, () => 401),
      ...Array.from({ length: 5 }, () => 429),
    ]);
    const blocked = await request(16);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.cookies).toHaveLength(0);
  });

  it('throttles login attempts that rotate the X-API-Key header', async () => {
    const codes: number[] = [];
    // AUTH_RATE_LIMIT is 10/minute. Fifteen attempts from one address must not all be
    // served just because each carried a different made-up key.
    for (let index = 0; index < 15; index += 1) {
      const response = await request(index);
      codes.push(response.statusCode);
    }

    expect(codes.filter((code) => code === 429).length).toBeGreaterThan(0);
    // The first ten are the budget; everything after it is refused.
    expect(codes.slice(10).every((code) => code === 429)).toBe(true);
  });
});
