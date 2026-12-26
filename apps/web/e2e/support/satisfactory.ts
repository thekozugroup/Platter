import type { Locator, Page } from '@playwright/test';
import { expect, type PlatterApi } from './fixtures';

export async function changeFactoryPorts(page: Page, platter: PlatterApi, mobile: boolean) {
  const id = await platter.createFactory();
  const activate = (control: Locator) => (mobile ? control.tap() : control.click());
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    const { allocations } = await platter.server(id);
    const current = allocations.find((row) => row.name === 'game')!.hostPort;
    const messaging = allocations.find((row) => row.name === 'messaging')!.hostPort;
    expect(messaging).not.toBe(current);
    expect(allocations.find((row) => row.name === 'api')?.hostPort).toBe(current);
    const port = [28412, 28413, 28414].find((value) => ![current, messaging].includes(value))!;

    await page.goto(`/servers/${id}/network`);
    await expect(page.getByText('Reliable messaging', { exact: true }).first()).toBeVisible();
    const guidance = page.getByRole('region', { name: 'Reachability' });
    await expect(guidance).toContainText(`Players need ${current} UDP and TCP`);
    await expect(guidance).toContainText(`${messaging} TCP for reliable messaging`);
    await activate(button('Change port for Server API'));
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('spinbutton', { name: 'New port' });
    await expect(input).toHaveValue(String(current));
    await expect(input).toBeFocused();
    const apply = dialog.getByRole('button', { name: 'Change both' });
    await expect(apply).toBeDisabled();
    await input.fill(String(messaging));
    await activate(apply);
    await expect(
      dialog.getByText(/already in use|already allocated|already taken|already assigned/i),
    ).toBeVisible();
    await input.fill(String(port));
    await activate(apply);
    await expect(dialog.getByText(`Game and API ports changed to ${port}`)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeFocused();
    await activate(dialog.getByRole('button', { name: 'Done' }));
    await expect(button('Change port for Server API')).toBeFocused();
    await expect(guidance).toContainText(`Players need ${port} UDP and TCP`);
    const next = (await platter.server(id)).allocations;
    expect(next).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'game',
          hostPort: port,
          containerPort: port,
          protocol: 'udp',
        }),
        expect.objectContaining({
          name: 'api',
          hostPort: port,
          containerPort: port,
          protocol: 'tcp',
        }),
        expect.objectContaining({
          name: 'messaging',
          hostPort: messaging,
          containerPort: messaging,
        }),
      ]),
    );
    if (mobile) return;
    await activate(button('Start').first());
    await expect(page.getByText('Running', { exact: true }).first()).toBeVisible({
      timeout: 45000,
    });
    await expect(button('Change port for Game')).toHaveCount(0);
    await page.goto(`/servers/${id}`);
    await expect(page.getByText(/provides logs only/)).toBeVisible();
    await expect(page.getByPlaceholder(/for history/)).toHaveCount(0);
    await activate(button('Stop').first());
    await expect(page.getByText('Offline', { exact: true }).first()).toBeVisible({
      timeout: 30000,
    });
  } finally {
    await platter.deleteServer(id);
  }
}
