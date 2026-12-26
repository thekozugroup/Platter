import { expect, test } from './support/fixtures';
import { exerciseModpack } from './support/modpack';

test('a Modrinth pack keeps its exact version until an operator stages an update', async ({
  owner,
  platter,
}) => {
  await exerciseModpack(owner, platter, false);
});

test('one pack lookup checks different pins and links the right server to its review', async ({
  owner: page,
  platter,
}) => {
  const code = 'PackGroup' + Date.now().toString(36);
  const ids: string[] = [];
  const reads: string[] = [];
  const observe = (request: { url(): string }) => {
    if (/\/modpacks?\/updates?$/.test(request.url())) reads.push(request.url());
  };
  page.on('request', observe);
  try {
    const older = code + ' A';
    const current = code + ' B';
    ids.push(await platter.createPackServer(older, 'Trail105'));
    ids.push(await platter.createPackServer(current, 'Trail110'));
    await page.goto('/servers?q=' + code);
    const checks = page.getByRole('region', { name: 'Modrinth updates' });
    await expect(checks.getByRole('status')).toContainText('2 servers');
    expect(reads).toHaveLength(0);
    const batch = page.waitForResponse((response) => response.url().endsWith('/modpacks/updates'));
    await checks.getByRole('button', { name: 'Check pack updates' }).click();
    const result = await batch;
    expect(result.status()).toBe(200);
    expect(result.request().postDataJSON().serverIds.sort()).toEqual([...ids].sort());
    await expect(checks.getByRole('status')).toContainText('2 of 2 checked · 1 update');
    await expect(checks.getByText(/No newer stable release/)).toBeVisible();
    expect(reads).toHaveLength(1);
    const review = checks.getByRole('link', { name: 'Review update for ' + older });
    await expect(review).toHaveAttribute('href', '/servers/' + ids[0] + '/mods');
    await review.click();
    await expect(page.getByText('Configured · 1.0.5', { exact: false }).first()).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Target version' })).toHaveValue('Trail110');
    expect((await platter.server(ids[0]!)).variables.MODRINTH_VERSION).toBe('Trail105');
  } finally {
    page.off('request', observe);
    for (const id of ids) await platter.deleteServer(id);
  }
});
