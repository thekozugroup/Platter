import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { prisma } from '../../db.js';
import * as passwords from '../../lib/password.js';
import { generateRecoveryCodes, generateTotpSecret, hashRecoveryCode } from '../../lib/totp.js';
import { config } from '../../config.js';
import { REFRESH_COOKIE_NAME } from '../../plugins/auth.js';
import { buildTestApp, closeTestHarness, createTestUser, resetDatabase } from '../helpers.js';

const app = await buildTestApp();
const auth = API_PREFIX + '/auth/';
beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});
afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
  await closeTestHarness();
});

const current = (accessToken: string) =>
  app.inject({
    method: 'GET',
    url: auth + 'me',
    headers: { authorization: 'Bearer ' + accessToken },
  });
async function login(account: { email: string; password: string }) {
  const signed = await app.inject({
    method: 'POST',
    url: auth + 'login',
    payload: { email: account.email, password: account.password },
  });
  expect(signed.statusCode).toBe(200);
  const token = signed.cookies.find((cookie) => cookie.name === REFRESH_COOKIE_NAME)?.value;
  if (!token) throw new Error('Missing refresh cookie');
  return { token, access: signed.json<{ accessToken: string }>().accessToken };
}
const refresh = (token: string) =>
  app.inject({ method: 'POST', url: auth + 'refresh', cookies: { [REFRESH_COOKIE_NAME]: token } });

it('assigns a single owner under concurrent first-run registrations', async () => {
  const replies = await Promise.all(
    ['west', 'east'].map((name) =>
      app.inject({
        method: 'POST',
        url: auth + 'register',
        payload: {
          username: name,
          email: name + '@platter.test',
          password: 'Trial-fixture-28!' + name,
          displayName: name,
        },
      }),
    ),
  );
  expect(await prisma.user.count({ where: { role: 'owner' } })).toBe(1);
  expect(replies.map((row) => row.statusCode).sort()).toEqual(
    config.registrationEnabled ? [201, 201] : [201, 403],
  );
  const created = replies.find((r) => r.statusCode === 201)!;
  expect((await current(created.json<{ accessToken: string }>().accessToken)).statusCode).toBe(200);
});
it('preserves the cookie through a storage failure and clears it on confirmed reuse', async () => {
  const member = await createTestUser('member');
  const browser = await login(member);
  vi.spyOn(app, 'rotateRefreshToken').mockRejectedValueOnce(new Error('temporary storage failure'));
  const interrupted = await refresh(browser.token);
  expect(interrupted.statusCode).toBe(500);
  expect(interrupted.cookies.some(({ name }) => name === REFRESH_COOKIE_NAME)).toBe(false);
  expect((await refresh(browser.token)).statusCode).toBe(200);
  const reused = await refresh(browser.token);
  expect(reused.statusCode).toBe(401);
  expect(reused.cookies.find(({ name }) => name === REFRESH_COOKIE_NAME)?.value).toBe('');
});

it('commits exactly one refresh then closes the family on concurrent reuse', async () => {
  const owner = await createTestUser();
  const family = await login(owner);
  const competing = await Promise.all([refresh(family.token), refresh(family.token)]);
  expect(competing.map((response) => response.statusCode).sort()).toEqual([200, 401]);
  const minted = competing.find((response) => response.statusCode === 200)!;
  expect((await current(minted.json<{ accessToken: string }>().accessToken)).statusCode).toBe(401);
  expect((await current(family.access)).statusCode).toBe(401);
  expect((await current(owner.accessToken)).statusCode).toBe(200);
});
it('allows older access tokens after rotation but invalidates every generation on logout', async () => {
  const owner = await createTestUser();
  const first = await login(owner);
  const second = await refresh(first.token);
  expect(second.statusCode).toBe(200);
  const rotated = second.json<{ accessToken: string }>().accessToken;
  expect((await current(first.access)).statusCode).toBe(200);
  expect((await current(rotated)).statusCode).toBe(200);
  const logout = await app.inject({
    method: 'POST',
    url: auth + 'logout',
    cookies: { [REFRESH_COOKIE_NAME]: first.token },
  });
  expect(logout.statusCode).toBe(200);
  expect((await current(first.access)).statusCode).toBe(401);
  expect((await current(rotated)).statusCode).toBe(401);
  expect((await current(owner.accessToken)).statusCode).toBe(200);
});
it('does not publish a first owner if the initial session cannot be saved', async () => {
  const issue = vi
    .spyOn(app, 'issueRefreshToken')
    .mockRejectedValueOnce(new Error('session storage unavailable'));
  const register = () =>
    app.inject({
      method: 'POST',
      url: auth + 'register',
      payload: {
        username: 'west',
        email: 'west@platter.test',
        password: 'Trial-fixture-28!west',
        displayName: 'West',
      },
    });
  expect((await register()).statusCode).toBe(500);
  expect(issue).toHaveBeenCalledOnce();
  expect(await prisma.user.count()).toBe(0);
  expect((await register()).statusCode).toBe(201);
  expect(await prisma.user.count({ where: { role: 'owner' } })).toBe(1);
});

it('rechecks the password record before creating a new login', async () => {
  const owner = await createTestUser();
  const replacement = await passwords.hashPassword('Replacement-password-51!');
  const realVerify = passwords.verifyPassword;
  vi.spyOn(passwords, 'verifyPassword').mockImplementationOnce(async (hash, password) => {
    const valid = await realVerify(hash, password);
    await prisma.user.update({ where: { id: owner.id }, data: { passwordHash: replacement } });
    return valid;
  });
  const response = await app.inject({
    method: 'POST',
    url: auth + 'login',
    payload: { email: owner.email, password: owner.password },
  });
  expect(response.statusCode).toBe(401);
  expect(response.cookies).toHaveLength(0);
  expect(await prisma.session.count({ where: { userId: owner.id } })).toBe(1);
});

it('spends a recovery code only once across two simultaneous logins', async () => {
  const owner = await createTestUser();
  const [code, spare] = generateRecoveryCodes(2) as [string, string];
  await prisma.user.update({
    where: { id: owner.id },
    data: {
      totpEnabled: true,
      totpSecret: generateTotpSecret(),
      recoveryCodes: JSON.stringify([code, spare].map(hashRecoveryCode)),
    },
  });
  const recover = (recoveryCode: string) =>
    app.inject({
      method: 'POST',
      url: auth + 'totp/recover',
      payload: { email: owner.email, password: owner.password, recoveryCode },
    });
  const results = await Promise.all([recover(code), recover(code)]);
  expect(results.map((row) => row.statusCode).sort()).toEqual([200, 401]);
  expect((await recover(spare)).statusCode).toBe(200);
  expect((await recover(code)).statusCode).toBe(401);
});

it('revokes browser sessions and API keys together after an administrator resets a password', async () => {
  const owner = await createTestUser('owner');
  const member = await createTestUser('member');
  const browser = await login(member);
  const key = await app.inject({
    method: 'POST',
    url: auth + 'keys',
    headers: { authorization: 'Bearer ' + member.accessToken },
    payload: { name: 'Temporary key', scopes: ['server.view'] },
  });
  expect(key.statusCode).toBe(201);
  const response = await app.inject({
    method: 'PATCH',
    url: API_PREFIX + '/users/' + member.id,
    headers: { authorization: 'Bearer ' + owner.accessToken },
    payload: { password: 'Replaced-password-31!' },
  });
  expect(response.statusCode).toBe(200);
  expect((await current(member.accessToken)).statusCode).toBe(401);
  expect((await current(browser.access)).statusCode).toBe(401);
  expect((await refresh(browser.token)).statusCode).toBe(401);
  expect(await prisma.apiKey.count({ where: { userId: member.id } })).toBe(0);
  expect((await current(owner.accessToken)).statusCode).toBe(200);
});

it('cancels a password change when the device signs out during hashing', async () => {
  const account = await createTestUser();
  const browser = await login(account);
  const before = await prisma.user.findUniqueOrThrow({ where: { id: account.id } });
  const realHash = passwords.hashPassword;
  vi.spyOn(passwords, 'hashPassword').mockImplementationOnce(async (password) => {
    const result = await realHash(password);
    await app.revokeRefreshToken(browser.token);
    return result;
  });
  const changed = await app.inject({
    method: 'POST',
    url: auth + 'password',
    headers: { authorization: 'Bearer ' + browser.access },
    payload: { currentPassword: account.password, newPassword: 'Replaced-password-31!' },
  });
  expect(changed.statusCode).toBe(401);
  const after = await prisma.user.findUniqueOrThrow({ where: { id: account.id } });
  expect(after.passwordHash === before.passwordHash).toBe(true);
  expect((await current(account.accessToken)).statusCode).toBe(200);
});

it('prevents an old refresh cookie from surviving a password change', async () => {
  const owner = await createTestUser();
  const family = await login(owner);
  const changed = await app.inject({
    method: 'POST',
    url: auth + 'password',
    headers: { authorization: 'Bearer ' + family.access },
    payload: { currentPassword: owner.password, newPassword: 'Sample-new-password-32!' },
  });
  expect(changed.statusCode).toBe(200);
  expect((await current(owner.accessToken)).statusCode).toBe(401);
  expect((await current(family.access)).statusCode).toBe(401);
  expect((await refresh(family.token)).statusCode).toBe(401);
});
