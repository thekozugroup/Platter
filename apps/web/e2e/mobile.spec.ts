import { expect, signIn, test } from './support/fixtures';
import { scheduledBackup } from './support/scheduled-backup';
import { exerciseModpack } from './support/modpack';
import { changeFactoryPorts } from './support/satisfactory';
import { upgradeBedrock } from './support/bedrock';

/**
 * The same app on a 390px phone.
 *
 * Two pieces of chrome swap at the 768px breakpoint and they have to swap *together*: the
 * always-visible sidebar becomes a sheet behind a button, and a bottom bar appears carrying
 * the four destinations a thumb needs. Getting one without the other is the failure that
 * matters — a phone with no sidebar and no bottom bar has no navigation at all, and a phone
 * with both has two.
 *
 * This project runs with a real phone device profile, so touch and the narrow viewport are
 * the ones a phone actually gets rather than a squashed desktop. It signs in on its own
 * context for the same reason: the desktop worker's session is 1280px wide and reusing it
 * would test a resized desktop, which is not the thing.
 */

test.describe('on a phone', () => {
  test('add TCP and move both Bedrock ports by touch', async ({ page, platter }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await signIn(page);
    await upgradeBedrock(page, platter, true);
  });

  test('a Modrinth pack opens from a version link and can be updated by touch', async ({
    page,
    platter,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await signIn(page);
    await exerciseModpack(page, platter, true);
  });

  test('a stopped server can be backed up and checked by touch', async ({ page, platter }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await signIn(page);
    await scheduledBackup(page, platter, true);
  });

  test('an operator can move both Satisfactory ports by touch', async ({ page, platter }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await signIn(page);
    await changeFactoryPorts(page, platter, true);
  });

  test('the server list fits a small phone at double text size', async ({ page, platter }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await signIn(page);
    const code = Date.now().toString(36);
    const name = 'Valley ' + code + 'v'.repeat(32);
    const id = await platter.createPaperServer(name);
    try {
      await page.setViewportSize({ width: 320, height: 780 });
      await page.goto('/servers?q=' + code);
      await page.addStyleTag({ content: 'html { font-size: 200% }' });

      const main = page.getByRole('main');
      const title = main.getByRole('heading', { name, exact: true });
      const fits = () =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        );
      await expect(title).toBeVisible();
      await expect.poll(() => title.evaluate((el) => el.clientWidth)).toBeGreaterThan(80);
      await expect.poll(fits).toBe(true);

      const view = main.getByRole('radiogroup', { name: 'View' });
      await view.getByText('List', { exact: true }).tap();
      await expect(view.getByRole('radio', { name: 'List' })).toBeChecked();
      await expect.poll(fits).toBe(true);
      await view.getByText('Grid', { exact: true }).tap();
      await expect(view.getByRole('radio', { name: 'Grid' })).toBeChecked();

      await main.getByRole('searchbox').fill('missing-' + code + 'z'.repeat(70));
      await expect(main.getByRole('heading', { name: 'No matching servers' })).toBeVisible();
      await expect.poll(fits).toBe(true);
      await main.getByRole('button', { name: 'Clear the filters' }).tap();
      await expect(title).toBeVisible();
    } finally {
      await platter.deleteServer(id);
    }
  });

  test('the sidebar becomes a sheet, the bottom bar appears, and both navigate', async ({
    page,
  }) => {
    await signIn(page);

    // ---- The bottom bar is there, and it is navigation ---------------------------------
    const bottomBar = page.getByRole('navigation', { name: 'Primary' });
    await expect(bottomBar).toBeVisible();

    for (const destination of ['Home', 'Servers', 'New', 'Account']) {
      await expect(bottomBar.getByRole('tab', { name: destination })).toBeVisible();
    }
    // It knows where you are, rather than being four inert links.
    await expect(bottomBar.getByRole('tab', { name: 'Home' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Every destination is a real touch target. 44px is the floor; these are 56.
    const box = await bottomBar.getByRole('tab', { name: 'Servers' }).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(44);

    // ---- The sidebar is not on screen; a button opens it -------------------------------
    // Before the sheet is opened there is exactly one navigation landmark, which is the
    // bottom bar. Two would mean the desktop rail is still mounted and visible underneath.
    await expect(page.getByRole('navigation')).toHaveCount(1);

    const opener = page.getByRole('button', { name: 'Open navigation' });
    await expect(opener).toBeVisible();
    await expect(opener).toHaveAttribute('aria-expanded', 'false');

    await opener.tap();

    const sheet = page.getByRole('dialog', { name: 'Sidebar' });
    await expect(sheet).toBeVisible();
    // The full set of destinations, not a reduced one — the bottom bar is the shortcut, the
    // sheet is the whole map.
    await expect(sheet.getByRole('link', { name: 'Dashboard' })).toBeVisible();
    await expect(sheet.getByRole('link', { name: 'Servers' })).toBeVisible();
    await expect(sheet.getByRole('link', { name: 'New server' })).toBeVisible();

    // And it closes again without a mouse.
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(opener).toHaveAttribute('aria-expanded', 'false');

    // ---- The bottom bar takes you somewhere, and follows where you go ------------------
    await bottomBar.getByRole('tab', { name: 'Servers' }).tap();

    await expect(page).toHaveURL(/\/servers$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Servers' })).toBeVisible();
    await expect(bottomBar.getByRole('tab', { name: 'Servers' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(bottomBar.getByRole('tab', { name: 'Home' })).toHaveAttribute(
      'aria-selected',
      'false',
    );

    // Still there on the next screen. The bar is chrome, not a homepage widget.
    await expect(bottomBar).toBeVisible();
  });
});
