import { createHash } from 'node:crypto';
import { storedZip } from '../../../scripts/fixtures/stored-zip.mjs';
import { expect, expectNativeDownload, test } from './support/fixtures';

const file = (name: string, text: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
});

test('imports a zipped world and leaves later edits intact on a repeated extraction', async ({
  owner: page,
  platter,
}) => {
  const server = await platter.createPaperServer('E2E World ' + Date.now().toString(36));
  const errors: Error[] = [];
  const record = (error: Error) => errors.push(error);
  page.on('pageerror', record);
  try {
    await page.goto('/servers/' + server + '/files');
    const name = 'Pine Ridge.zip';
    const path = 'Pine Ridge/region/notes.txt';
    const buffer = storedZip('region/notes.txt', Buffer.from('Pine Ridge spawn'));
    await page
      .locator('input[type=file]')
      .setInputFiles({ name, mimeType: 'application/zip', buffer });
    await page.getByRole('button', { name: 'Actions for ' + name }).click();
    const filename = await expectNativeDownload(
      page,
      () => page.getByRole('menuitem', { name: 'Download', exact: true }).click(),
      createHash('sha256').update(buffer).digest('hex'),
    );
    expect(filename).toBe(name);

    const review = page.getByRole('alertdialog', { name: 'Extract this archive?' });
    const extract = async () => {
      await page.getByRole('button', { name: 'Actions for ' + name }).click();
      await page.getByRole('menuitem', { name: 'Extract…' }).click();
      await expect(review.getByRole('textbox', { name: /Subfolder/ })).toHaveValue('Pine Ridge');
      await review.getByRole('button', { name: 'Extract' }).click();
    };
    await extract();
    await expect(review).toBeHidden();
    await expect(page.getByRole('button', { name: 'Pine Ridge', exact: true })).toBeVisible();
    expect(await platter.readNote(server, path)).toBe('Pine Ridge spawn');

    await platter.writeNote(server, 'A later change', path);
    await extract();
    await expect(review.getByRole('alert')).toContainText(/file already exists/i);
    expect(await platter.readNote(server, path)).toBe('A later change');
    await review.getByRole('button', { name: 'Cancel' }).click();
    await expect(review).toBeHidden();
    expect(errors.map((error) => error.message)).toEqual([]);
  } finally {
    page.off('pageerror', record);
    await platter.deleteServer(server);
  }
});

test('pages a large folder and never overwrites a hidden file without consent', async ({
  owner: page,
  platter,
}) => {
  const server = await platter.createPaperServer(`E2E Files ${Date.now().toString(36)}`);
  try {
    // The note sorts after these 100 files. Seed in small batches using
    // the real API so the browser journey starts with two populated pages.
    await platter.writeNote(server, 'original');
    for (let start = 0; start < 100; start += 4) {
      await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          platter.writeNote(server, 'region', `a-${String(start + index).padStart(3, '0')}.txt`),
        ),
      );
    }
    await page.goto(`/servers/${server}/files`);
    const upload = page.locator('input[type=file]');
    const queue = page.getByRole('region', { name: 'Uploads' });
    const pager = page.getByRole('navigation', { name: 'File pages above results' });
    const listing = page.getByRole('table', { name: 'Files and folders' });
    const note = listing.getByRole('button', { name: 'travel-notes.txt', exact: true });
    await expect(listing.getByRole('row')).toHaveCount(101);
    await expect(note).toHaveCount(0);
    await listing.getByRole('checkbox', { name: 'Select all items on this page' }).press('Space');
    await expect(page.getByText('100 items selected')).toBeVisible();
    await pager.getByRole('button', { name: 'Next page' }).click();
    await expect(note).toBeVisible();
    await expect(page.getByText('100 items selected')).toHaveCount(0);
    const search = page.getByRole('searchbox', { name: 'Search this folder' });
    await search.fill('travel-notes');
    await expect(page.getByText('1–1 of 1 match')).toBeVisible();
    await search.clear();
    await expect(pager.getByRole('spinbutton', { name: 'Page' })).toHaveValue('1');
    await expect(note).toHaveCount(0);

    await page.getByRole('button', { name: 'New file' }).click();
    const create = page.getByRole('dialog', { name: 'New file' });
    await create.getByRole('textbox', { name: 'Name' }).fill('travel-notes.txt');
    await create.getByRole('button', { name: 'Create file' }).click();
    await expect(create.getByText(/already taken|already exists/i)).toBeVisible();
    await create.getByRole('button', { name: 'Cancel' }).click();
    expect(await platter.readNote(server)).toBe('original');

    await upload.setInputFiles(file('travel-notes.txt', 'replacement'));
    const replace = queue.getByRole('button', { name: 'Replace file travel-notes.txt' });
    await replace.click();
    const review = page.getByRole('alertdialog');
    await expect(review.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(replace).toBeFocused();
    expect(await platter.readNote(server)).toBe('original');
    await replace.click();
    await review.getByRole('button', { name: 'Replace file' }).click();
    await expect.poll(() => platter.readNote(server)).toBe('replacement');
  } finally {
    await platter.deleteServer(server);
  }
});

test('preserves the editor draft across a concurrent server write until an explicit reload', async ({
  owner: page,
  platter,
}) => {
  const server = await platter.createPaperServer(`E2E Editor ${Date.now().toString(36)}`);
  const path = 'travel-notes.txt';
  try {
    await platter.writeNote(server, 'Morning\r\nBase camp');
    await page.goto(`/servers/${server}/files`);
    await page.getByRole('button', { name: path, exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Contents of ' + path });
    await expect(editor).toContainText('Base camp');
    await editor.press('Control+End');
    await page.keyboard.type(' west');
    await platter.writeNote(server, 'Evening\r\nSummit');
    // A second operator changed the file without notifying this tab.
    const attempted = page.waitForResponse(
      (res) => res.url().endsWith('/files/content') && res.request().method() === 'PUT',
    );
    await editor.press('Control+s');
    expect((await attempted).status()).toBe(409);
    const stale = page.getByRole('alert').filter({ hasText: 'The file changed on the server.' });
    await expect(stale).toBeVisible();
    await expect(editor).toContainText('Base camp west');
    expect(await platter.readNote(server)).toBe('Evening\r\nSummit');

    const reload = page.getByRole('button', { name: 'Reload from server' });
    await reload.click();
    const confirmation = page.getByRole('alertdialog', { name: 'Reload from server?' });
    await expect(confirmation.getByRole('button', { name: 'Keep editing' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(editor).toContainText('Base camp west');
    await reload.click();
    await confirmation.getByRole('button', { name: 'Discard and reload' }).click();
    await expect(editor).toContainText('Summit');
    await expect(stale).toHaveCount(0);

    // Every successful save must update the revision for the next one.
    let expected = 'Evening\r\nSummit';
    for (const text of [' east', ' ridge']) {
      expected += text;
      await editor.press('Control+End');
      await page.keyboard.type(text);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(() => platter.readNote(server)).toBe(expected);
    }
  } finally {
    await platter.deleteServer(server);
  }
});
