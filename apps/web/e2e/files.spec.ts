import { expect, test } from './support/fixtures';

const file = (name: string, text: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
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
