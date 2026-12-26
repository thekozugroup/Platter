import type { Locator, Page } from '@playwright/test';
import { copyFieldValue, expect, type PlatterApi } from './fixtures';

export async function expectBedrockPair(platter: PlatterApi, id: string, ip: string, port: number) {
  const server = await platter.server(id);
  expect(server).toMatchObject({
    status: 'provisioning',
    autoStart: false,
    connectString: ip + ':' + port,
    variables: { VERSION: 'LATEST', SERVER_PUBLIC_IP: ip },
  });
  const binding = { hostPort: port, containerPort: port };
  expect(server.allocations).toHaveLength(2);
  expect(server.allocations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...binding, name: 'game', protocol: 'udp', primary: true }),
      expect.objectContaining({ ...binding, name: 'signal', protocol: 'tcp', primary: false }),
    ]),
  );
}

export async function upgradeBedrock(page: Page, platter: PlatterApi, mobile: boolean) {
  const id = await platter.createLegacyBedrock();
  const ip = '192.0.2.7';
  const activate = (control: Locator) => (mobile ? control.tap() : control.press('Enter'));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    const staged = await platter.changeGameSettings(id, { VERSION: 'LATEST' });
    expect(staged.variables.SERVER_PUBLIC_IP).toBeUndefined();
    expect(staged).toMatchObject({ bedrockIssue: 'tcp', connectString: null });
    expect(staged.allocations).toHaveLength(1);
    expect(staged.allocations[0]).toMatchObject({
      name: 'game',
      protocol: 'udp',
      containerPort: 19132,
    });
    const port = staged.allocations[0]!.hostPort;
    await page.goto('/servers/' + id + '/network');
    const setup = button('Set up TCP');
    await expect(setup).toBeVisible();
    await expect(page.getByText('Check Bedrock before the next start')).toBeVisible();
    const start = page.getByRole('button', { name: /^Start — unavailable\..*enable TCP/ });
    await expect(start).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByText('Players type this')).toHaveCount(0);
    await expect(copyFieldValue(page, 'Connect address')).toHaveCount(0);
    await activate(setup);
    const address = page.getByRole('textbox', { name: /Player-facing IPv4 address/ });
    await expect(address).toBeFocused();
    const enable = button('Enable TCP on ' + port);
    await address.fill(ip + ':' + port);
    await expect(enable).toBeDisabled();
    await address.fill(ip);
    await activate(button('Cancel'));
    await expect(setup).toBeFocused();
    expect((await platter.server(id)).allocations).toEqual(staged.allocations);
    await activate(setup);
    await expect(address).toHaveValue('');
    await address.fill(ip);
    const submit = async (revision: string | undefined) => {
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/servers/' + id + '/network/bedrock-signal')),
        activate(enable),
      ]);
      expect(response.request().postDataJSON()).toEqual({
        expectedGamePort: port,
        expectedSettingsRevision: revision,
        publicIp: ip,
        enableTcp: true,
      });
      return response.status();
    };
    let revision = staged.settingsRevision;
    const connections = page.getByRole('region', { name: 'Bedrock connections' });
    if (!mobile) {
      // A second authenticated session saves while this draft is still open.
      const changed = await platter.changeGameSettings(id, { SERVER_NAME: 'New lobby' });
      expect(changed.settingsRevision).not.toBe(revision);
      expect(await submit(revision)).toBe(409);
      const conflict = connections.getByRole('alert');
      await expect(conflict).toContainText('Settings or ports changed');
      await expect(conflict).toBeFocused();
      expect((await platter.server(id)).allocations).toEqual(staged.allocations);
      await activate(setup);
      await expect(conflict).toHaveCount(0);
      await expect(address).toHaveValue('');
      await address.fill(ip);
      revision = changed.settingsRevision;
    }
    expect(await submit(revision)).toBe(200);
    const connect = copyFieldValue(page, 'Connect address');
    await expect(connect).toHaveText(ip + ':' + port);
    await expect(page.getByText('Check Bedrock before the next start')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Start(?: |$)/ })).toBeEnabled();
    await expect(setup).toHaveCount(0);
    await expect(connections).toBeFocused();
    await expectBedrockPair(platter, id, ip, port);

    const change = button('Change port for Bedrock connection');
    await activate(change);
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Change Bedrock ports' })).toBeVisible();
    await expect(dialog).toHaveAccessibleName('Change Bedrock ports');
    const number = dialog.getByRole('spinbutton', { name: 'New port' });
    await expect(number).toHaveValue(String(port));
    const next = port === 28418 ? 28419 : 28418;
    await number.fill(String(next));
    await activate(dialog.getByRole('button', { name: 'Change both' }));
    await expect(dialog).toContainText('TCP and UDP changed to ' + next);
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeFocused();
    await expect(dialog).toHaveAccessibleName('Change Bedrock ports');
    await activate(dialog.getByRole('button', { name: 'Done' }));
    await expect(change).toBeFocused();
    await expect(connect).toHaveText(ip + ':' + next);
    await expectBedrockPair(platter, id, ip, next);
    expect((await platter.server(id)).variables.EULA).toBe('false');
  } finally {
    await platter.deleteServer(id);
  }
}
