import { randomUUID } from 'node:crypto';
import { storedZip } from '../../../scripts/fixtures/stored-zip.mjs';
import { choose, expect, test } from './support/fixtures';

test('uploads an existing Factorio save before the first start', async ({
  owner: page,
  platter,
}) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByRole('navigation').getByRole('link', { name: 'New server' }).click();
  await choose(page.getByRole('radio', { name: /Factorio/ }));
  await button('Next').click();
  await page
    .getByRole('textbox', { name: 'Server name' })
    .fill('Factory ' + Date.now().toString(36));
  await button('Next').click();
  const password = page.getByLabel(/RCON password/);
  await password.fill(randomUUID());
  // A valid form must still wait for an explicit Create action.
  await password.press('Enter');
  await button('Back').click();
  await button('Next').press('Enter');

  const start = page.getByRole('checkbox', { name: 'Start after creating' });
  await expect(start).toBeChecked();
  await page.getByRole('checkbox', { name: 'Generate a save if none exists' }).press('Space');
  await expect(start).not.toBeChecked();
  await expect(start).toBeDisabled();
  const [created] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/servers'),
    ),
    button('Create server').click(),
  ]);
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await expect(page).toHaveURL(new RegExp('/servers/' + id + '/files$'));
    const flags = { autoStart: false, autoRestart: true };
    expect(await platter.server(id)).toMatchObject({
      ...flags,
      status: 'provisioning',
      installedAt: null,
      startedAt: null,
      variables: { GENERATE_NEW_SAVE: 'false' },
    });

    await button('New folder').click();
    await page.getByRole('dialog').getByRole('textbox').fill('saves');
    await button('Create folder').click();
    await button('saves').click();
    await expect(page.getByRole('navigation', { name: 'Folder path' })).toContainText('saves');
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      button('Upload').click(),
    ]);
    const name = 'Blue circuits.zip';
    // The storage preflight checks the save's location and extension, not the game data.
    await chooser.setFiles({
      name,
      mimeType: 'application/zip',
      buffer: storedZip('world/note.txt', Buffer.from('mock driver fixture')),
    });
    await expect(button('Actions for ' + name)).toBeVisible();
    expect((await platter.server(id)).installedAt).toBeNull();

    // The mock driver emits a Minecraft readiness line. Factorio stays in starting.
    const [started] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/servers/' + id + '/power'),
      ),
      button('Start').click(),
    ]);
    expect(started.status()).toBe(200);
    expect(await platter.server(id)).toMatchObject({
      ...flags,
      status: expect.stringMatching(/^(starting|running)$/),
      installedAt: expect.any(String),
      startedAt: expect.any(String),
    });
  } finally {
    await platter.deleteServer(id);
  }
});
