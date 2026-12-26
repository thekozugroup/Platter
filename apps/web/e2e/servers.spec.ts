import { expect, test } from './support/fixtures';

test('recovers a stale server page and clears a search without reviving the previous filter', async ({
  owner: page,
  platter,
}) => {
  const code = Date.now().toString(36);
  const id = await platter.createPaperServer('E2E Valley ' + code);
  const search = page.getByRole('searchbox', { name: 'Search', exact: true });
  const card = page.getByRole('main').getByRole('link', { name: new RegExp('E2E Valley ' + code) });
  try {
    await page.goto('/servers?page=999&q=' + code);
    await expect(card).toBeVisible();
    await expect(page).toHaveURL('/servers?q=' + code);
    await expect(search).toHaveValue(code);

    await search.fill('missing-' + code);
    await expect(card).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'No matching servers' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No servers yet' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await expect(card).toBeVisible();
    await expect(page).toHaveURL('/servers');
  } finally {
    await platter.deleteServer(id);
  }
});
