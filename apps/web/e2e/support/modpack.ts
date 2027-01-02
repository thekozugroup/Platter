import type { Locator, Page } from '@playwright/test';
import { choose, expect, expectNativeDownload, type PlatterApi } from './fixtures';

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
  const preview = button('Preview pack files');
  await expect(preview).toHaveAccessibleDescription(/Optional .* archive download/);
  const reading = page.waitForResponse((response) =>
    response.url().endsWith('/modpacks/modrinth/PltrPack/preview'),
  );
  await activate(preview);
  const response = await reading;
  expect(response.status()).toBe(200);
  const previewed = await response.json();
  expect(previewed).toMatchObject({
    projectId: 'PltrPack',
    versionId: 'Trail100',
    gameVersion: '26.1.1',
    loaderVersion: '0.16.0',
    required: { count: 3, bytes: 620015 },
    optional: { count: 1, bytes: 480000 },
    clientOnly: 1,
    overrides: { count: 2, bytes: 12 },
  });
  await expect(picker).toContainText(/Pack index . 3 required files.*1 optional.*1 client-only/);
  await activate(picker.getByText('Required mod JARs (3)', { exact: true }));
  await expect(picker.getByText('mods/climbing-tools.jar', { exact: true })).toBeVisible();
  await expect(picker).not.toContainText('summit-shaders');
  await fits(picker);
  await activate(button('Hide preview'));
  await expect(picker.getByText('mods/climbing-tools.jar')).toHaveCount(0);
  await expect(versions).toHaveValue('Trail100');
  await expect(create).toBeDisabled();
  await choose(page.getByRole('checkbox', { name: /Minecraft EULA/i }));
  await activate(create);
  await page.waitForURL(/\/servers\/srv_[^/]+$/);
  const id = page.url().split('/').at(-1)!;

  try {
    // The sidebar may also announce the same status in a visually hidden label.
    const running = page
      .getByRole('main')
      .getByRole('status', { name: 'Up and accepting players.' });
    await expect(running).toBeVisible({ timeout: 90_000 });
    const pin = {
      TYPE: 'MODRINTH',
      MODRINTH_MODPACK: 'PltrPack',
      MODRINTH_VERSION: 'Trail100',
      MODRINTH_LOADER: 'fabric',
      VERSION: '26.1.1',
      JAVA_VERSION: '25',
    };
    const initialVariables = (await platter.server(id)).variables;
    expect(initialVariables).toMatchObject(pin);

    const check = button('Check for pack updates');
    if (mobile) {
      await activate(page.getByRole('tab', { name: 'Mods' }));
      await activate(check);
    } else {
      await page.getByRole('main').getByRole('link', { name: 'All servers' }).click();
      const packs = page.getByRole('region', { name: 'Modrinth updates' });
      await expect(packs.getByRole('status')).toContainText('Nothing is installed');
      const summary = page.waitForResponse((response) =>
        response.url().endsWith('/servers/' + id + '/modpack/update'),
      );
      await packs.getByRole('button', { name: 'Check pack updates' }).click();
      expect(await (await summary).json()).toMatchObject({
        current: { id: 'Trail100' },
        update: { id: 'Trail110' },
      });
      const link = packs.getByRole('link', { name: 'Review update for ' + name });
      await expect(link).toHaveAttribute('href', '/servers/' + id + '/mods');
      await link.click();
    }
    await expect(picker).toContainText('Configured · 1.0.0');
    await expect(picker).toContainText('A newer stable release is available · 1.1.0');
    const target = picker.getByRole('combobox', { name: 'Target version' });
    await expect(target).toHaveValue('Trail110');
    // The newer beta is opt-in. Neither the Forge build nor the 26.1.2-only build fits.
    await expect(target.getByRole('option', { name: /beta/ })).toHaveCount(1);
    await expect(target.getByRole('option', { name: /2\.0\.0|2\.1\.0/ })).toHaveCount(0);
    await expect(picker.getByRole('combobox', { name: 'Minecraft version' })).toHaveCount(0);
    const notes = button('Release notes');
    await expect(picker).toContainText('This change skips 1 stable release.');
    await expect(notes).toHaveAttribute('aria-expanded', 'false');
    await activate(notes);
    const history = picker.getByRole('region', { name: /^Release notes,/ });
    const releases = history.getByRole('listitem');
    await expect(releases).toHaveCount(2);
    await expect(releases.first()).toContainText('Move your items out of the quarry');
    await expect(releases.first().getByRole('link')).toHaveAttribute(
      'href',
      'https://modrinth.com/modpack/PltrPack/version/Trail105',
    );
    await expect(releases.last()).toContainText('Start your client with the same version.');
    await expect(history.getByRole('link')).toHaveCount(2);
    await fits(history);
    await activate(notes);
    await expect(history).toBeHidden();
    const review = button('Review update');
    await expect(review).toBeDisabled();
    await expect(review).toHaveAccessibleDescription(/Stop the server/);
    await fits(picker);
    const local = picker.getByRole('checkbox', { name: 'Check server config files' });
    await expect(local).not.toBeChecked();
    if (mobile) {
      await platter.editPackConfig(id);
      await activate(picker.getByText('Check server config files', { exact: true }));
      await expect(local).toBeChecked();
    }
    const compare = button('Compare pack files');
    await fits(compare);
    const comparison = page.waitForResponse((response) =>
      response.url().endsWith('/modpack/compare'),
    );
    await activate(compare);
    const compared = await comparison;
    expect(compared.ok()).toBe(true);
    expect(compared.request().postDataJSON().checkLocalConfig ?? false).toBe(mobile);
    if (mobile) {
      expect(compared.headers()['cache-control']).toBe('no-store');
      expect((await compared.json()).localConfig).toMatchObject({
        complete: true,
        hashedBytes: 10,
        modified: { count: 1, paths: ['config/trails.toml'] },
        missing: { count: 1, paths: ['config/huts.json'] },
      });
      expect(await compared.text()).not.toMatch(/trails = 9|configPlan|sha256|[a-f0-9]{64}/);
      const findings = picker.getByRole('region', { name: 'Server config findings' });
      await expect(picker.getByText(/2 files to review/)).toBeVisible();
      await activate(
        findings.getByText('Local files that differ from both packs (1)', { exact: true }),
      );
      await expect(findings.getByText('config/trails.toml')).toBeVisible();
      await fits(findings);
      expect(await platter.readNote(id, 'config/trails.toml')).toBe('trails = 9');
    } else {
      expect(await compared.json()).not.toHaveProperty('localConfig');
      await expect(picker.getByRole('region', { name: 'Server config findings' })).toHaveCount(0);
    }
    await expect(picker.getByText('1 removed · 1 changed · 1 added · 2 unchanged')).toBeVisible();
    await activate(picker.getByText('Removed (1)', { exact: true }));
    await expect(picker.getByText('mods/old-villages.jar')).toBeVisible();
    await expect(picker).not.toContainText('summit-shaders');
    await expect(picker.getByText('Fabric 0.16.0', { exact: true })).toBeVisible();
    await expect(picker.getByText('Fabric 0.17.2', { exact: true })).toBeVisible();
    await activate(picker.getByText('Changed overrides (1)', { exact: true }));
    await expect(
      picker
        .getByRole('region', { name: 'Bundled server overrides' })
        .getByText('config/trails.toml'),
    ).toBeVisible();
    await expect(picker).not.toContainText('graphics.ini');
    await expect(review).toBeDisabled();
    expect((await platter.server(id)).variables.MODRINTH_VERSION).toBe('Trail100');
    await fits(picker);
    await activate(button('Hide comparison'));

    await platter.stageModSamples(id);
    // Only the old local mod is absent from the index. The other names are
    // declared as optional and client-only, even though neither is hashed.
    const legacy = 'mods/café-legacy.jar';
    const marker = 'fixture bytes stay local';
    for (const path of [legacy, 'mods/waypoints.jar', 'mods/summit-shaders.jar']) {
      await platter.writeNote(id, marker, path);
    }
    const extras = picker.getByRole('checkbox', { name: 'Look for extra JARs' });
    const toggleExtras = picker.getByText('Look for extra JARs', { exact: true });
    const checkMods = button('Check server mods');
    const checkFiles = async (inventory: boolean) => {
      const reportRequest = page.waitForResponse((response) =>
        response.url().endsWith('/servers/' + id + '/modpack/check-files'),
      );
      await activate(checkMods);
      const report = await reportRequest;
      expect(report.status()).toBe(200);
      expect(report.headers()['cache-control']).toBe('no-store');
      expect(report.request().postDataJSON()).toEqual({
        projectId: 'PltrPack',
        expectedVersion: 'Trail100',
        gameVersion: '26.1.1',
        loader: 'fabric',
        currentSize: previewed.size,
        ...(inventory ? { includeExtraJars: true } : {}),
      });
      expect(await report.text()).not.toContain(marker);
      const data = await report.json();
      expect(data).toMatchObject({
        versionId: 'Trail100',
        expected: 3,
        matched: 1,
        hashedBytes: 15,
        missing: { count: 1, paths: ['mods/old-villages.jar'] },
        changed: { count: 1, paths: ['mods/climbing-tools.jar'] },
        excluded: { optional: 1, clientOnly: 1 },
      });
      return data;
    };
    await expect(extras).not.toBeChecked();
    await fits(checkMods);
    const hashes = await checkFiles(false);
    expect(hashes).not.toHaveProperty('extraJars');
    expect(JSON.stringify(hashes)).not.toContain(legacy);
    await expect(picker).not.toContainText(legacy);
    await expect(picker).toContainText('1 of 3 eligible JARs matched');
    await activate(picker.getByText('Missing from disk (1)', { exact: true }));
    await expect(
      picker.getByText('mods/old-villages.jar', { exact: true }).filter({ visible: true }),
    ).toHaveCount(1);

    if (mobile) await toggleExtras.tap();
    else await extras.press('Space');
    await expect(extras).toBeChecked();
    await expect(picker).not.toContainText('1 of 3 eligible JARs matched');
    const inventory = await checkFiles(true);
    expect(inventory.extraJars).toEqual({ complete: true, count: 1, paths: [legacy] });
    await expect(picker).toContainText('1 extra JAR found.');
    await expect(picker).toContainText('local mods you added intentionally');
    await activate(picker.getByText('Extra JARs (1)', { exact: true }));
    const listed = picker.getByRole('list', { name: 'Extra JARs (1)' });
    await expect(listed.getByRole('listitem')).toHaveText([legacy]);
    await fits(listed);
    expect(await platter.readNote(id, legacy)).toBe(marker);
    await activate(toggleExtras);
    await expect(extras).not.toBeChecked();
    await expect(picker).not.toContainText(legacy);
    await fits(picker);
    expect((await platter.server(id)).status).toBe('running');

    await activate(power('Stop'));
    await expect(review).toBeEnabled({ timeout: 90_000 });
    await platter.writeNote(id, 'Before the upgrade');
    await platter.uploadSaveRecord(id, '26.1.2');
    await activate(review);
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Alpine Trails · 1.0.0 → 1.1.0');
    await expect(dialog).toContainText('This change skips 1 stable release.');
    await expect(dialog).toContainText('Make a backup first');
    await expect(dialog).toContainText('Java 25');
    const inspectSave = async (action: Locator) => {
      const response = page.waitForResponse((r) =>
        r.url().endsWith('/servers/' + id + '/world-version'),
      );
      await activate(action);
      const data = await (await response).json();
      expect(data).toMatchObject({
        status: 'known',
        serverId: id,
        version: '26.1.2',
        targetVersion: '26.1.1',
        relation: 'newer',
      });
      expect(JSON.stringify(data)).not.toContain('private-world');
      await expect(page.getByText(/The save is newer than the configured game/i)).toBeVisible();
    };
    // A newer synthetic save remains an explicit warning during review
    // and after restore. This test runs only the mock game.
    await inspectSave(dialog.getByRole('button', { name: 'Check saved version' }));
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
    const { id: backupId, digest, size } = await platter.verifySingleBackup(id);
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
    }

    // Restoring files must not change any setting or restart the server.
    const beforeRestore = (await platter.server(id)).variables;
    await platter.writeNote(id, 'After the upgrade');
    await platter.addUpgradeFile(id);
    await platter.expectUpgradeFile(id, true);
    const backups = page.getByRole('tab', { name: 'Backups' });
    await activate(backups);
    const recovery = page.getByRole('link', { name: 'Review pack version' });
    const metadata = page.getByText(/Configured at backup/);
    await expect(metadata).toContainText(/PltrPack.*Trail100/);
    await expect(recovery).toBeVisible();
    await fits(recovery);
    const menu = page.getByRole('button', {
      name: /^More actions for Before a Modrinth pack change/,
    });
    await activate(menu);
    const verified = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/backups/' + backupId + '/verify'),
    );
    await activate(page.getByRole('menuitem', { name: 'Verify archive' }));
    const report = (await (await verified).json()) as {
      bytes: number;
      entries: number;
      verifiedAt: string;
    };
    expect(report.bytes).toBeGreaterThan(0);
    expect(report.entries).toBeGreaterThan(0);
    const validation = page.getByRole('status').filter({ hasText: /Verified .*expanded/ });
    await expect(validation).toBeVisible();
    await expect(validation.locator('time')).toHaveAttribute('datetime', report.verifiedAt);
    await fits(validation);
    await activate(menu);
    const filename = await expectNativeDownload(
      page,
      () => activate(page.getByRole('menuitem', { name: 'Download the archive' })),
      digest,
    );
    expect(filename).toMatch(/^Before_a_Modrinth_pack_change.*\.tar\.gz$/);
    const details = button('Download details');
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    const checksum = page.getByRole('group', { name: 'SHA-256' }).locator('pre');
    await expect(checksum).toHaveText(digest);
    await fits(checksum);
    const recorded = page.getByText(/^Archive size ·/);
    await expect(recorded).toBeVisible();
    expect((await recorded.innerText()).replace(/\D/g, '')).toBe(String(size));
    await activate(details);
    await expect(checksum).toBeHidden();
    await expect(validation).toBeVisible();
    expect((await platter.server(id)).status).toBe('running');
    expect(await platter.readNote(id)).toBe('After the upgrade');
    await activate(button('Restore'));
    await expect(dialog).toContainText('pack version unchanged');
    await expect(dialog).toContainText(/PltrPack.*Trail100.*installed version may differ/);
    await fits(dialog);
    const replace = dialog.getByRole('checkbox', { name: 'Replace all server files' });
    await expect(replace).not.toBeChecked();
    await expect(dialog).toContainText('Merging keeps newer files');
    // Replacement is destructive and always opt-in. Select the actual visible label.
    await activate(dialog.getByText('Replace all server files', { exact: true }));
    await expect(replace).toBeChecked();
    const result = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/backups/' + backupId + '/restore'),
    );
    await expect(dialog.getByRole('alert')).toContainText('Deletes files added since this backup');
    await activate(dialog.getByRole('button', { name: 'Replace files and restore' }));
    expect(await (await result).json()).toMatchObject({ ok: true, stoppedServer: true });
    await expect(dialog).toBeHidden();
    expect(await platter.readNote(id)).toBe('Before the upgrade');
    await platter.expectUpgradeFile(id, false);
    expect(await platter.readNote(id, 'mods/climbing-tools.jar')).toBe('modified');
    const restored = await platter.server(id);
    expect(restored.status).toBe('offline');
    expect(restored.variables).toEqual(beforeRestore);
    await inspectSave(button('Check saved version'));

    // The archive history belongs to the server, not this tab's memory.
    const stamp = page.getByText(/^Last restored /).locator('time');
    await expect(stamp).toBeVisible();
    const when = await stamp.getAttribute('datetime');
    expect(when).toBeTruthy();
    if (!mobile) {
      await page.reload();
      await expect(stamp).toHaveAttribute('datetime', when!);
    }

    // The review link is a local hint. Checking and pinning are explicit actions.
    await activate(recovery);
    await expect(picker).toContainText(/Trail100.*configured at backup time/);
    await expect(target).toHaveCount(0);
    await fits(picker);
    const lookup = page.waitForRequest((request) => request.url().includes('/modpack/versions'));
    await activate(button('Check backup version'));
    expect(new URL((await lookup).url()).searchParams.get('requestedVersion')).toBe('Trail100');
    const summary = picker.getByRole('group', { name: 'Backup version' });
    await expect(summary).toContainText('1.0.0 · Stable');
    await expect(summary).toContainText('ID Trail100');
    await expect(target).toHaveCount(0);
    await fits(picker);
    await activate(button('Review change'));
    await expect(dialog).toContainText('Alpine Trails · 1.1.0 → 1.0.0');
    await expect(dialog).toContainText('older build');
    await expect(dialog).not.toContainText('This change skips');
    await expect(dialog).toContainText('ID Trail100');
    await fits(dialog);
    expect((await platter.server(id)).variables).toEqual(beforeRestore);
    await expect(pinButton).toBeEnabled();
    await activate(pinButton);
    await expect(dialog).toBeHidden();
    await expect(picker).toContainText('Version pinned. Start the server to apply it');
    const recovered = await platter.server(id);
    expect(recovered.status).toBe('offline');
    expect(recovered.variables).toEqual(initialVariables);
    expect(await platter.readNote(id)).toBe('Before the upgrade');
    await activate(backups);
    await expect(metadata).toContainText('Trail100');
    await expect(recovery).toHaveCount(0);
  } finally {
    await platter.deleteServer(id);
  }
}
