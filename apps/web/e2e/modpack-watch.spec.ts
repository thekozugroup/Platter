import type { ModpackWatch } from '@platter/shared';
import type { Locator, Request } from '@playwright/test';
import { expect, test } from './support/fixtures';

test('daily checks need consent for each pack release and never stage the update', async ({
  owner: page,
  platter,
}) => {
  const name = 'Daily trails ' + Date.now().toString(36);
  const id = await platter.createPackServer(name, 'Trail105');
  const path = '/servers/' + id;
  const route = path + '/modpack/';
  const daily = page.getByRole('region', { name: 'Daily pack checks' });
  const button = (label: string) => daily.getByRole('button', { name: label, exact: true });
  const setup = button('Set up daily checks');
  const stop = button('Stop daily checks');
  const requests: string[] = [];
  const observe = (request: Request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/v1' + path + '/')) return;
    if (request.method() === 'GET' && !/\/modpack\/(versions|update)$/.test(url.pathname)) return;
    requests.push(request.method() + ' ' + url.pathname.split('/').pop());
  };
  const press = async (control: Locator) => {
    await expect(control).toBeEnabled();
    await control.press('Enter');
  };
  const save = async (label: string, body: unknown) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith(route + 'watch') && r.request().method() === 'PUT',
      ),
      press(button(label)),
    ]);
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual(body);
    return (await response.json()) as ModpackWatch;
  };
  const enable = async (versionId: string, expectedRevision: string | null) => {
    await press(setup);
    const watch = await save('Enable daily checks', {
      enabled: true,
      expectedRevision,
      pin: { projectId: 'PltrPack', versionId, gameVersion: '26.1.1', loader: 'fabric' },
    });
    await expect(stop).toBeVisible();
    return watch;
  };
  const reloadOff = async () => {
    const [response] = await Promise.all([
      // A development remount can cancel the first GET after its
      // headers arrive. Wait for the request whose body the panel read.
      page.waitForResponse(async (r) => {
        if (!r.url().endsWith(route + 'watch') || r.request().method() !== 'GET') return false;
        return r.body().then(
          () => true,
          () => false,
        );
      }),
      page.reload(),
    ]);
    expect(response.status()).toBe(200);
    const watch = (await response.json()) as ModpackWatch;
    expect(watch).toMatchObject({
      serverId: id,
      state: 'off',
      checkedAt: null,
      summary: null,
      nextCheckAt: null,
    });
    await expect(setup).toBeVisible();
    return watch.revision;
  };
  page.on('request', observe);
  try {
    await page.goto(path + '/mods');
    await press(setup);
    await expect(button('Enable daily checks')).toBeVisible();
    await expect(daily).toContainText('PltrPack');
    await expect(daily).toContainText('Trail105');
    await expect(daily).toContainText('once a day');
    await press(button('Cancel'));
    await expect(setup).toBeFocused();
    expect(requests).toEqual([]);

    await enable('Trail105', null);
    await page.goto('/');
    // The real scheduler runs every 15s and the Dashboard refreshes its cached list every 10s.
    const link = page
      .getByRole('link', { name: /Update available/ })
      .and(page.getByRole('link', { name: new RegExp(name) }));
    await expect(link).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole('heading', { name: 'Daily pack checks' })).toBeVisible();
    await expect(link).toHaveAttribute('href', path + '/mods#pack-checks');
    await link.press('Enter');
    await expect(stop).toBeVisible();
    await expect(daily.getByRole('status')).toContainText(
      /A newer stable release is available.*1\.1\.0/,
    );
    await expect(page.getByRole('combobox', { name: 'Target version' })).toHaveCount(0);
    expect(requests).toEqual(['PUT watch']);
    expect(await platter.server(id)).toMatchObject({
      status: 'provisioning',
      variables: { MODRINTH_VERSION: 'Trail105' },
    });

    await press(page.getByRole('button', { name: 'Check for pack updates' }));
    await expect(page.getByRole('combobox', { name: 'Target version' })).toHaveValue('Trail110');
    await press(page.getByRole('button', { name: 'Review update' }));
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Alpine Trails · 1.0.5 → 1.1.0');
    await press(dialog.getByRole('button', { name: 'Pin version' }));
    await expect(dialog).toBeHidden();
    await expect(setup).toBeVisible();
    const revision = await reloadOff();
    expect(await platter.server(id)).toMatchObject({
      status: 'provisioning',
      variables: { MODRINTH_VERSION: 'Trail110' },
    });
    expect(requests).toEqual(['PUT watch', 'GET versions', 'POST version']);

    const renewed = await enable('Trail110', revision);
    await save('Stop daily checks', { enabled: false, expectedRevision: renewed.revision });
    await expect(setup).toBeVisible();
    await reloadOff();
    expect(requests).toEqual([
      'PUT watch',
      'GET versions',
      'POST version',
      'PUT watch',
      'PUT watch',
    ]);
  } finally {
    page.off('request', observe);
    await platter.deleteServer(id);
  }
});
