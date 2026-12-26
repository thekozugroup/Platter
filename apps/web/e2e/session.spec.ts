import { expect, test, type Route } from '@playwright/test';

// No account or API calls. The browser still handles a real rotating,
// HTTP-only cookie and opens two independent application documents.
for (const locking of ['Web Locks', 'LAN fallback']) {
  test(
    'two tabs rotate one cookie safely and stay signed out offline with ' + locking,
    async ({ context, page }) => {
      if (locking === 'LAN fallback') {
        await context.addInitScript(() =>
          Object.defineProperty(navigator, 'locks', { value: undefined }),
        );
      }
      let serial = 0,
        rotations = 0,
        overlaps = 0,
        active = false,
        logout = 0;
      let revoked = false;
      let who = 'Ada';
      const issue = async (route: Route) => {
        const next = ++serial;
        await route.fulfill({
          headers: {
            'set-cookie': 'session_test=' + next + '; Path=/api/v1/auth; HttpOnly; SameSite=Lax',
          },
          json: {
            user: {
              id: 'usr_' + who,
              displayName: who,
              email: who + '@example.invalid',
              username: who,
              role: 'member',
              avatarColor: '#124674',
              totpEnabled: false,
              createdAt: '2026-01-01T00:00:00Z',
              lastLoginAt: null,
            },
            accessToken: 'fixture-only-' + next,
            expiresIn: 900,
          },
        });
      };
      await context.route('**/api/v1/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/auth/login')) return issue(route);
        if (path.endsWith('/auth/logout')) {
          logout++;
          return route.abort('failed');
        }
        if (path.endsWith('/auth/refresh')) {
          const cookie = await route.request().headerValue('cookie');
          if (revoked)
            return route.fulfill({
              status: 401,
              json: { error: { code: 'token_expired', message: 'Expired' } },
            });
          if (!cookie || active || cookie !== 'session_test=' + serial) {
            if (cookie) overlaps++;
            return route.fulfill({
              status: 401,
              json: { error: { code: 'token_expired', message: 'Expired' } },
            });
          }
          active = true;
          rotations++;
          await new Promise((resolve) => setTimeout(resolve, 120));
          active = false;
          return issue(route);
        }
        if (path.endsWith('/system/info'))
          return route.fulfill({
            json: { needsSetup: false, features: { registrationEnabled: false, metrics: false } },
          });
        return route.fulfill({
          json: { data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 1 } },
        });
      });
      await page.goto('/login');
      const signIn = async () => {
        await page.getByLabel('Email').fill(who + '@example.invalid');
        await page.getByLabel('Password', { exact: true }).fill('fixture-password');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await expect(page.getByRole('button', { name: 'Account: ' + who })).toBeVisible();
      };
      await signIn();
      const other = await context.newPage();
      await Promise.all([page.reload(), other.goto('/')]);
      for (const tab of [page, other]) {
        await expect(tab.getByRole('button', { name: 'Account: Ada' })).toBeVisible();
      }
      expect(rotations).toBe(2);
      expect(overlaps).toBe(0);
      expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toMatch(
        /fixture-only|usr_Ada|fixture-password/,
      );
      await page.getByRole('button', { name: 'Account: Ada' }).click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
      const login = other.getByRole('heading', { name: 'Sign in' });
      await expect(login).toBeVisible();
      await expect.poll(() => logout).toBe(1);
      await other.reload();
      await expect(login).toBeVisible();
      expect(rotations).toBe(2);
      who = 'Bea';
      await signIn();
      // A different login may only be adopted by consciously reloading.
      await expect(login).toBeVisible();
      await other.reload();
      await expect(other.getByRole('button', { name: 'Account: Bea' })).toBeVisible();
      expect(rotations).toBe(3);
      // A rejected family also clears the tab that is not refreshing.
      revoked = true;
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      await expect(login).toBeVisible();
    },
  );
}
