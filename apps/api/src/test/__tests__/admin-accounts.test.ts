import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { prisma } from '../../db.js';
import * as passwords from '../../lib/password.js';
import { newId } from '../../lib/ids.js';
import { generateApiKey } from '../../plugins/auth.js';
import {
  apiKeyHeaders,
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  resetDatabase,
  type TestUser,
} from '../helpers.js';

const app = await buildTestApp();
const users = API_PREFIX + '/users';
const me = API_PREFIX + '/auth/me';
const body = {
  email: 'river@platter.test',
  username: 'river',
  displayName: 'River',
  password: 'Throwaway-credential-43!',
};
const update = (actor: TestUser, target: TestUser, payload: object) =>
  app.inject({
    method: 'PATCH',
    url: users + '/' + target.id,
    headers: authHeaders(actor),
    payload,
  });
async function unrestricted(user: TestUser) {
  const { token, prefix, tokenHash } = generateApiKey();
  await prisma.apiKey.create({
    data: {
      id: newId('key'),
      userId: user.id,
      name: 'Temporary reader',
      prefix,
      tokenHash,
      scopes: '[]',
    },
  });
  return apiKeyHeaders(token);
}
beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});
afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
  await closeTestHarness();
});

it('counts active owners across pages and rejects ambiguous suspension filters', async () => {
  const active = await createTestUser('owner');
  const offline = await createTestUser('owner', { suspended: true });
  const headers = authHeaders(active);
  for (const [suspended, expected] of [
    ['false', active],
    ['true', offline],
  ] as const) {
    const reply = await app.inject({
      headers,
      url: users + '?role=owner&perPage=1&suspended=' + suspended,
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({ data: [{ id: expected.id }], meta: { total: 1 } });
  }
  expect((await app.inject({ headers, url: users + '?suspended=maybe' })).statusCode).toBe(422);
});

it.each(['demote', 'suspend', 'delete'])(
  'does not %s the last active owner even with inactive owners on file',
  async (action) => {
    const owner = await createTestUser('owner');
    await createTestUser('owner', { suspended: true });
    const response =
      action === 'delete'
        ? await app.inject({
            method: 'DELETE',
            url: users + '/' + owner.id,
            headers: authHeaders(owner),
          })
        : await update(
            owner,
            owner,
            action === 'suspend' ? { suspended: true } : { role: 'member' },
          );
    expect(response.statusCode).toBe(409);
    expect(await prisma.user.count({ where: { role: 'owner', suspended: false } })).toBe(1);
  },
);

it('allows removing a suspended owner when the other owner is active', async () => {
  const active = await createTestUser('owner');
  const suspended = await createTestUser('owner', { suspended: true });
  const result = await app.inject({
    method: 'DELETE',
    url: users + '/' + suspended.id,
    headers: authHeaders(active),
  });
  expect(result.statusCode).toBe(200);
});

it('prevents two simultaneous owner demotions from losing the last active owner', async () => {
  const west = await createTestUser('owner');
  const east = await createTestUser('owner');
  const results = await Promise.all([
    update(west, west, { role: 'admin' }),
    update(east, east, { role: 'admin' }),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(await prisma.user.count({ where: { role: 'owner', suspended: false } })).toBe(1);
});

it('requires current password verification even when editing yourself as an admin', async () => {
  const admin = await createTestUser('admin');
  const result = await update(admin, admin, {
    password: body.password,
    displayName: body.displayName,
  });
  expect(result.statusCode).toBe(403);
  expect((await app.inject({ url: me, headers: authHeaders(admin) })).statusCode).toBe(200);
  const unchanged = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
  expect(unchanged.displayName).toBe(admin.displayName);
});

it('keeps unrestricted key reads while reserving identity and account changes for an interactive sign-in', async () => {
  const owner = await createTestUser('owner');
  const member = await createTestUser('member');
  const headers = await unrestricted(owner);
  expect((await app.inject({ url: users, headers })).statusCode).toBe(200);
  const replies = [
    await app.inject({ method: 'POST', url: users, headers, payload: body }),
    await app.inject({
      method: 'PATCH',
      url: users + '/' + member.id,
      headers,
      payload: { password: body.password },
    }),
    await app.inject({
      method: 'PATCH',
      url: users + '/' + member.id,
      headers,
      payload: { role: 'owner' },
    }),
    await app.inject({
      method: 'PATCH',
      url: me,
      headers,
      payload: { email: 'other@platter.test' },
    }),
    await app.inject({ method: 'DELETE', url: users + '/' + member.id, headers }),
  ];
  expect(replies.map((r) => r.statusCode)).toEqual([403, 403, 403, 403, 403]);
  expect(await prisma.user.count()).toBe(2);
  expect((await app.inject({ url: me, headers: authHeaders(member) })).statusCode).toBe(200);
});

it('ends browser logins on suspension while leaving disabled keys available after reactivation', async () => {
  const owner = await createTestUser('owner');
  const member = await createTestUser('member');
  const headers = await unrestricted(member);
  expect((await update(owner, member, { suspended: true })).statusCode).toBe(200);
  expect((await app.inject({ url: me, headers })).statusCode).toBe(403);
  expect((await update(owner, member, { suspended: false })).statusCode).toBe(200);
  expect((await app.inject({ url: me, headers })).statusCode).toBe(200);
  expect((await app.inject({ url: me, headers: authHeaders(member) })).statusCode).toBe(401);
});

it.each(['create', 'reset'] as const)(
  'rechecks an admin demoted during password hashing for %s',
  async (action) => {
    const owner = await createTestUser('owner');
    const admin = await createTestUser('admin');
    const member = await createTestUser('member');
    const hash = passwords.hashPassword;
    vi.spyOn(passwords, 'hashPassword').mockImplementationOnce(async (input) => {
      const saved = await hash(input);
      expect((await update(owner, admin, { role: 'member' })).statusCode).toBe(200);
      return saved;
    });
    const response =
      action === 'create'
        ? await app.inject({
            method: 'POST',
            url: users,
            headers: authHeaders(admin),
            payload: body,
          })
        : await update(admin, member, { password: body.password });
    expect(response.statusCode).toBe(403);
    expect(await prisma.user.count()).toBe(3);
    expect((await app.inject({ url: me, headers: authHeaders(member) })).statusCode).toBe(200);
  },
);
