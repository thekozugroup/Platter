import type { Locator, Page } from '@playwright/test';
import { choose, expect, type PlatterApi } from './fixtures';

/** Same server lifecycle at both widths. The phone opens an exact link, desktop searches. */
export async function exerciseModpack(page: Page, platter: PlatterApi, mobile: boolean) {
  const name = `E2E Alpine ${Date.now().toString(36)}`;
  const activate = (target: Locator) => (mobile ? target.tap() : target.click());
  const button = (label: string) => page.getByRole('button', { name: label, exact: true });
  const power = (action: string) => button(mobile ? `${action} ${name}` : action);
  const fits = async (target: Locator) => {
    const bounds = await target.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(await target.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  };

  await activate(
    mobile
      ? page.getByRole('navigation', { name: 'Primary' }).getByRole('tab', { name: 'New' })
      : page.getByRole('navigation').getByRole('link', { name: 'New server' }),
  );
  await choose(page.getByRole('radio', { name: /Minecraft Java Edition/ }));
  await activate(button('Next'));
  await choose(page.getByRole('radio', { name: /^Modrinth pack/ }));
  await activate(button('Next'));
  await page.getByLabel('Server name').fill(name);
  await activate(button('Next'));

  const picker = page.getByRole('region', { name: 'Modrinth pack' });
  const search = picker.getByRole('searchbox', { name: 'Search Modrinth packs' });
  const create = button('Create server');
  await expect(search).toBeVisible();
  await expect(create).toHaveAccessibleDescription(/Choose a Modrinth pack/);
  if (mobile) {
    await search.fill('https://modrinth.com/modpack/alpine-trails/version/Trail100');
    await button('Open pack link').tap();
  } else {
    await search.fill('Alpine');
    await button('Choose Alpine Trails').click();
  }
  const versions = picker.getByRole('combobox', { name: 'Pack version' });
  if (!mobile) {
    await expect(versions).toHaveValue('Trail210');
    await versions.selectOption('Trail100');
  }
  await expect(versions).toHaveValue('Trail100');
  await expect(picker).toContainText('Java 25');
  await fits(picker);
  await expect(create).toBeDisabled();
  await choose(page.getByRole('checkbox', { name: /Minecraft EULA/i }));
  await activate(create);
  await page.waitForURL(/\/servers\/srv_[^/]+$/);
  const id = page.url().split('/').at(-1)!;

  try {
    const running = page.getByText('Running', { exact: true }).first();
    await expect(running).toBeVisible({ timeout: 90_000 });
    const pin = {
      TYPE: 'MODRINTH',
      MODRINTH_MODPACK: 'PltrPack',
      MODRINTH_VERSION: 'Trail100',
      MODRINTH_LOADER: 'fabric',
      VERSION: '26.1.1',
      JAVA_VERSION: '25',
    };
    expect((await platter.server(id)).variables).toMatchObject(pin);

    await activate(page.getByRole('tab', { name: 'Mods' }));
    const check = button('Check for pack updates');
    await activate(check);
    await expect(picker).toContainText('Configured · 1.0.0');
    await expect(picker).toContainText('A newer stable release is available · 1.1.0');
    const target = picker.getByRole('combobox', { name: 'Target version' });
    await expect(target).toHaveValue('Trail110');
    // The newer beta is opt-in. Neither the Forge build nor the 26.1.2-only build fits.
    await expect(target.getByRole('option', { name: /beta/ })).toHaveCount(1);
    await expect(target.getByRole('option', { name: /2\.0\.0|2\.1\.0/ })).toHaveCount(0);
    await expect(picker.getByRole('combobox', { name: 'Minecraft version' })).toHaveCount(0);
    const review = button('Review update');
    await expect(review).toBeDisabled();
    await expect(review).toHaveAccessibleDescription(/Stop the server/);
    await fits(picker);

    await activate(power('Stop'));
    await expect(review).toBeEnabled({ timeout: 90_000 });
    await platter.writeNote(id, 'Before the upgrade');
    await activate(review);
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Alpine Trails · 1.0.0 → 1.1.0');
    await expect(dialog).toContainText('Make a backup first');
    await expect(dialog).toContainText('Java 25');
    await fits(dialog);
    if (!mobile) {
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(review).toBeFocused();
      expect((await platter.server(id)).variables).toMatchObject(pin);
      await review.click();
    }
    await activate(dialog.getByRole('button', { name: 'Take a backup' }));
    await expect(dialog).toContainText('Backup completed', { timeout: 90_000 });
    const backupId = await platter.verifySingleBackup(id);
    expect(await platter.server(id)).toMatchObject({ status: 'offline', variables: pin });
    await fits(dialog);
    const pinButton = dialog.getByRole('button', { name: 'Pin version' });
    await expect(pinButton).toBeEnabled();
    await activate(pinButton);
    await expect(dialog).toBeHidden();
    await expect(picker).toContainText('Version pinned. Start the server to apply it');
    const updated = { ...pin, MODRINTH_VERSION: 'Trail110' };
    expect(await platter.server(id)).toMatchObject({ status: 'offline', variables: updated });
    await activate(power('Start'));
    await expect(running).toBeVisible({ timeout: 90_000 });
    await page.reload();
    await expect(running).toBeVisible();
    await activate(check);
    await expect(picker).toContainText('Configured · 1.1.0');
    await expect(picker).toContainText('No newer stable release');
    await expect(target).toHaveValue('');
    expect((await platter.server(id)).variables).toMatchObject(updated);

    if (!mobile) {
      await page.getByRole('tab', { name: 'Settings' }).click();
      await expect(page.getByText(/This version requires Java 25/)).toBeVisible();
      await page.getByRole('button', { name: /^Advanced settings/ }).click();
      await expect(page.getByRole('combobox', { name: /Java version|Server type/ })).toHaveCount(0);
      await page.getByRole('link', { name: 'Manage pack versions in Mods' }).click();
      await expect(check).toBeVisible();

      // File recovery must not silently change the configured pack or restart the game.
      await platter.writeNote(id, 'After the upgrade');
      await page.getByRole('tab', { name: 'Backups' }).click();
      await button('Restore').click();
      const restoreDialog = page.getByRole('alertdialog');
      await expect(restoreDialog).toContainText('pack version');
      const result = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().endsWith('/backups/' + backupId + '/restore'),
      );
      await restoreDialog.getByRole('button', { name: 'Stop the server and restore' }).click();
      expect(await (await result).json()).toMatchObject({ ok: true, stoppedServer: true });
      expect(await platter.readNote(id)).toBe('Before the upgrade');
      expect(await platter.server(id)).toMatchObject({ status: 'offline', variables: updated });
    }
  } finally {
    await platter.deleteServer(id);
  }
}
