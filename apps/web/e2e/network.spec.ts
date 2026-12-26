import { choose, copyFieldValue, expect, test } from './support/fixtures';
import { changeFactoryPorts } from './support/satisfactory';
import { expectBedrockPair, upgradeBedrock } from './support/bedrock';

test('a Satisfactory server starts with paired ports and offers a read-only console', async ({
  owner,
  platter,
}) => {
  await changeFactoryPorts(owner, platter, false);
});

test('a legacy Bedrock server adds TCP and moves both ports by keyboard', async ({
  owner,
  platter,
}) => {
  await upgradeBedrock(owner, platter, false);
});

test('new Bedrock servers require a player address and keep paired ports in Settings', async ({
  owner: page,
  platter,
}) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByRole('navigation').getByRole('link', { name: 'New server' }).click();
  await choose(page.getByRole('radio', { name: /Bedrock Edition/ }));
  await button('Next').click();
  await page
    .getByRole('textbox', { name: 'Server name', exact: true })
    .fill('New Bedrock ' + Date.now().toString(36));
  await button('Next').click();
  await choose(page.getByRole('checkbox', { name: /Minecraft EULA/ }));
  await page.getByRole('checkbox', { name: 'Start after creating' }).press('Space');
  const ip = '198.51.100.45';
  const address = page.getByRole('textbox', { name: /Player-facing IPv4 address/ });
  const version = page.getByRole('textbox', { name: /Server version/ });
  const create = button('Create server');
  await expect(create).toBeDisabled();
  await address.fill(ip + ':19132');
  await expect(address).toHaveValue(ip + ':19132');
  await expect(create).toBeDisabled();
  await address.fill(ip);
  await expect(create).toBeEnabled();
  const [created] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/servers'),
    ),
    create.click(),
  ]);
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    await expect(page).toHaveURL(new RegExp('/servers/' + id + '/files$'));
    const port = (await platter.server(id)).allocations[0]!.hostPort;
    await expectBedrockPair(platter, id, ip, port);
    // Prime the address cache. Reopening the same tab after the edit must show the new IP.
    const network = page.getByRole('tab', { name: 'Network', exact: true });
    const connect = copyFieldValue(page, 'Connect address');
    await network.press('Enter');
    await expect(connect).toHaveText(ip + ':' + port);
    await page.getByRole('link', { name: 'Review Bedrock settings' }).press('Enter');
    const save = button('Save settings');
    await expect(address).toHaveValue(ip);
    await version.fill('1.20.60.04');
    await expect(save).toBeDisabled();
    await version.fill('LATEST');
    await address.fill('127.0.0.1');
    await expect(save).toBeDisabled();
    await address.fill('192.0.2.1');
    await save.press('Enter');
    await expect(page.getByText('Settings saved', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Bedrock Edition settings/ })).toBeFocused();
    await network.press('Enter');
    await expect(connect).toHaveText('192.0.2.1:' + port);
    await expectBedrockPair(platter, id, '192.0.2.1', port);
  } finally {
    await platter.deleteServer(id);
  }
});
