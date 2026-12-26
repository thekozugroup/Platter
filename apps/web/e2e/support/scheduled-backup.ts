import type { Locator, Page } from '@playwright/test';
import { expect, type PlatterApi } from './fixtures';

/** Exercise a paused schedule so a real clock boundary can never dispatch a second job. */
export async function scheduledBackup(page: Page, platter: PlatterApi, mobile: boolean) {
  const name = 'Evening copy';
  const id = await platter.createPaperServer(`E2E Schedule ${Date.now().toString(36)}`);
  const activate = (target: Locator) => (mobile ? target.tap() : target.click());
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await platter.writeNote(id, 'An offline snapshot');
    await page.goto(`/servers/${id}/schedules`);
    await activate(button('New schedule'));
    await activate(page.getByRole('button', { name: /Daily backup/ }));
    await page.getByLabel('Name', { exact: true }).fill(name);
    for (const label of ['Skip when the server is offline', 'Enabled']) {
      const toggle = page.getByRole('checkbox', { name: label, exact: true });
      await expect(toggle).toBeChecked();
      if (mobile) await activate(page.getByText(label, { exact: true }));
      else {
        await toggle.focus();
        await page.keyboard.press('Space');
      }
      await expect(toggle).not.toBeChecked();
    }
    await activate(button('Create schedule'));
    const actions = button(`Actions for ${name}`);
    await activate(actions);
    const accepted = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/run'),
    );
    await activate(page.getByRole('menuitem', { name: 'Run it now' }));
    const result = await accepted;
    expect(result.status()).toBe(202);
    expect(await result.request().headerValue('x-platter-schedule-revision')).toMatch(
      /^[a-f0-9]{64}$/,
    );
    await expect(page.getByText('Backup complete', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByLabel(`Resume ${name}`)).not.toBeChecked();
    await platter.verifySingleBackup(id);

    await activate(actions);
    await activate(page.getByRole('menuitem', { name: 'Delete schedule' }));
    await activate(page.getByRole('alertdialog').getByRole('button', { name: 'Delete schedule' }));
    await expect(actions).toHaveCount(0);

    await activate(page.getByRole('tab', { name: 'Backups', exact: true }));
    const check = button('Check storage');
    await activate(check);
    await expect(page.getByText('No storage issues found')).toBeVisible();
    await expect(page.getByText(/1 completed backup checked · 1 file found/)).toBeVisible();
    await activate(button('Hide report'));
    await expect(check).toBeFocused();
    expect(await platter.readNote(id)).toBe('An offline snapshot');
  } finally {
    await platter.deleteServer(id);
  }
}
