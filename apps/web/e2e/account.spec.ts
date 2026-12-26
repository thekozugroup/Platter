import { randomUUID } from 'node:crypto';
import { TOTP, URI } from 'otpauth';
import { expect, signIn, test } from './support/fixtures';

// These tests issue short-lived credentials for disposable users. Keep the
// one-time values out of browser traces, screenshots and assertion output.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('a new key can list servers for 90 days by default and stops working on revocation', async ({
  page,
  platter,
}) => {
  const account = await platter.createMember();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, account);
    await page.goto('/account');
    const lifetime = page.getByLabel('Key lifetime');
    const name = page.getByLabel('New key name');
    await expect(lifetime).toHaveValue('90');
    await name.fill('Status reader');
    const [created] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/v1/auth/keys') && r.request().method() === 'POST',
      ),
      page.getByRole('button', { name: 'Create key' }).click(),
    ]);
    expect(created.status()).toBe(201);
    const { id, scopes, token, createdAt, expiresAt } = (await created.json()) as {
      id: string;
      scopes: string[];
      token: string;
      createdAt: string;
      expiresAt: string;
    };
    expect(scopes).toEqual(['server.view']);
    expect(Math.round((Date.parse(expiresAt) - Date.parse(createdAt)) / 86_400_000)).toBe(90);
    await expect(page.getByRole('heading', { name: 'Copy this token now' })).toBeFocused();
    const revealed = page.getByLabel('API token', { exact: true });
    expect((await revealed.inputValue()) === token && token.length > 20).toBe(true);
    const get = async (path: string) => {
      const reply = await page.request.get('/api/v1/' + path, { headers: { 'X-API-Key': token } });
      return reply.status();
    };
    expect(await get('servers')).toBe(200);
    expect(await get('auth/keys')).toBe(403);
    await page.getByRole('button', { name: 'I have saved it' }).click();
    await expect(revealed).toHaveCount(0);
    await expect(name).toBeFocused();
    await page.reload();
    const revoke = page.getByRole('button', { name: 'Revoke Status reader' });
    await expect(revoke).toBeVisible();
    await expect(revealed).toHaveCount(0);
    await expect(page.locator(`time[datetime="${expiresAt}"]`)).toHaveCount(1);
    const [revoked] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/v1/auth/keys/' + id) && r.request().method() === 'DELETE',
      ),
      revoke.click(),
    ]);
    expect(revoked.status()).toBe(200);
    await expect(revoke).toHaveCount(0);
    expect(await get('servers')).toBe(401);
  } finally {
    await account.remove();
  }
});

test('an operator can recover a two-factor login once and return to a bookmarked page', async ({
  page,
  platter,
}) => {
  const account = await platter.createMember();
  const security = '/api/v1/auth/';
  let recoveries = 0;
  page.on('request', (request) => {
    if (request.url().endsWith(security + 'totp/recover')) recoveries++;
  });
  const signOut = async () => {
    await page.getByRole('button', { name: 'Account: Server viewer' }).click();
    const [reply] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(security + 'logout')),
      page.getByRole('menuitem', { name: 'Sign out' }).click(),
    ]);
    expect(reply.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  };
  const submit = page.getByRole('button', { name: 'Sign in' });
  const useRecovery = async (code: string) => {
    await page.goto('/account');
    await page.getByLabel('Email').fill(account.email);
    await page.getByLabel('Password', { exact: true }).fill(account.password);
    await submit.click();
    await expect(page.getByLabel('Authentication code')).toBeFocused();
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code', { exact: true }).fill(code);
    const [result] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(security + 'totp/recover')),
      submit.click(),
    ]);
    return result.status();
  };
  try {
    await signIn(page, account);
    await page.goto('/account');
    const [setup] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(security + 'totp/setup')),
      page.getByRole('button', { name: 'Set it up' }).click(),
    ]);
    expect(setup.status()).toBe(200);
    const { otpauthUrl, recoveryCodes } = (await setup.json()) as {
      otpauthUrl: string;
      recoveryCodes: string[];
    };
    const profile = URI.parse(otpauthUrl);
    if (!(profile instanceof TOTP) || !recoveryCodes[0])
      throw new Error('Missing two-factor details');
    const entry = page.getByLabel('Code from your app');
    await expect(entry).toBeVisible();
    await entry.fill(profile.generate());
    const [confirmed] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(security + 'totp/confirm')),
      page.getByRole('button', { name: 'Turn on two-factor' }).click(),
    ]);
    expect(confirmed.status()).toBe(200);
    await expect(entry).toHaveCount(0);
    await signOut();
    expect(await useRecovery(recoveryCodes[0].toLowerCase())).toBe(200);
    await expect(page).toHaveURL(/\/account$/);
    await expect(page.getByLabel('New key name')).toBeVisible();
    await signOut();
    expect(await useRecovery(recoveryCodes[0])).toBe(401);
    await expect(page.getByText(/Each code works once/)).toBeVisible();
    await expect(page.getByLabel('Recovery code', { exact: true })).toBeFocused();
    expect(recoveries).toBe(2);
  } finally {
    await account.remove();
  }
});

test('an administrator can reset another person’s password and end their session on a phone', async ({
  page,
  request,
  platter,
}) => {
  const member = await platter.createMember();
  try {
    const login = (password: string) =>
      request.post('/api/v1/auth/login', {
        data: { email: member.email, password },
      });
    const first = await login(member.password);
    expect(first.status()).toBe(200);
    const { accessToken } = (await first.json()) as { accessToken: string };
    const sessionStatus = async () =>
      (
        await request.get('/api/v1/auth/me', {
          headers: { authorization: 'Bearer ' + accessToken },
        })
      ).status();
    expect(await sessionStatus()).toBe(200);

    await page.setViewportSize({ width: 390, height: 844 });
    await platter.transferSession(page);
    await page.goto('/admin/users');
    await page.getByRole('button', { name: 'Actions for Server viewer' }).click();
    await page.getByRole('menuitem', { name: 'Edit account' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit Server viewer' });
    await expect(edit).toContainText(member.email);
    await expect(edit).toContainText('removes all their API keys');
    const next = randomUUID() + 'hK7!';
    await edit.getByLabel('New password', { exact: true }).fill(next);
    const [saved] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/api/v1/users/') && r.request().method() === 'PATCH',
      ),
      edit.getByRole('button', { name: 'Save changes' }).click(),
    ]);
    expect(saved.status()).toBe(200);
    await expect(edit).toBeHidden();
    expect(await sessionStatus()).toBe(401);
    expect((await login(next)).status()).toBe(200);
  } finally {
    await member.remove();
  }
});
