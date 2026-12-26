import type { Request } from '@playwright/test';
import { expect, signIn, test } from './support/fixtures';

test('a collaborator starts with monitoring, gains a console only on save and loses it while connected', async ({
  owner,
  page: member,
  platter,
}) => {
  const account = await platter.createMember();
  const id = await platter.createPaperServer('Oak Forest ' + Date.now().toString(36));
  const path = '/servers/' + id;
  const endpoint = '/api/v1' + path + '/subusers';
  const privateReads: string[] = [];
  let connections = 0,
    readySessions = 0,
    changes = 0;
  member.on('request', (request) => {
    const url = new URL(request.url()).pathname;
    const root = '/api/v1' + path + '/';
    if (!url.startsWith(root)) return;
    const section = url.slice(root.length);
    // Tick health and player counts are public monitoring data.
    if (section !== 'players/health' && /^(players|files|backups|schedules)(\/|$)/.test(section))
      privateReads.push(url);
  });
  member.on('websocket', (socket) => {
    if (!socket.url().endsWith('/ws' + path + '/console')) return;
    connections++;
    // StrictMode may open and abandon a transport before the first frame.
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && (JSON.parse(payload) as { type: string }).type === 'ready')
        readySessions++;
    });
  });
  const count = (request: Request) => {
    if (request.url().includes(endpoint + '/') && request.method() === 'PATCH') changes++;
  };
  owner.on('request', count);
  try {
    await owner.goto(path + '/settings');
    await expect(owner.getByRole('radio', { name: /^View server/ })).toBeChecked();
    await owner.getByRole('textbox', { name: /Invite by email/ }).fill(account.email);
    const [invited] = await Promise.all([
      owner.waitForResponse((r) => r.url().endsWith(endpoint) && r.request().method() === 'POST'),
      owner.getByRole('button', { name: 'Add them' }).click(),
    ]);
    expect(invited.status()).toBe(201);
    const grant = (await invited.json()) as { id: string; permissions: string[] };
    expect(grant.permissions).toEqual(['server.view']);

    await member.setViewportSize({ width: 390, height: 844 });
    await signIn(member, account);
    const monitor = member.getByRole('heading', { name: 'Right now' });
    for (const target of [path, path + '/players']) {
      await member.goto(target);
      await expect(monitor).toBeVisible();
      await expect(member).toHaveURL(new RegExp(path + '/monitoring$'));
      await expect(
        member.getByRole('tab', { name: /^(Players|Console|Files|Backups|Schedules)$/ }),
      ).toHaveCount(0);
    }
    expect(privateReads).toEqual([]);
    expect(connections).toBe(0);

    const row = owner.getByRole('listitem').filter({ hasText: account.email });
    const save = row.getByRole('button', { name: 'Save access' });
    const operate = row.getByText('Can run it', { exact: true });
    await row.getByRole('button', { name: '1 permission', exact: true }).click();
    await operate.click();
    await expect(save).toBeEnabled();
    expect(changes).toBe(0);
    // This competing grant must survive the stale editor's first save.
    await platter.setGrant(id, grant.id, ['server.view', 'power.start']);
    const saveGrant = async () => {
      const [response] = await Promise.all([
        owner.waitForResponse(
          (r) => r.url().endsWith(endpoint + '/' + grant.id) && r.request().method() === 'PATCH',
        ),
        save.click(),
      ]);
      return response;
    };
    expect((await saveGrant()).status()).toBe(409);
    await row.getByRole('button', { name: 'Reload access' }).click();
    await expect(row.getByRole('checkbox', { name: 'Power Start' })).toBeChecked();
    // Custom access exposes the individual controls. Add only live logs.
    const consoleRead = row.getByRole('checkbox', { name: 'Console Read' });
    await consoleRead.press('Space');
    await expect(consoleRead).toBeChecked();
    const saved = await saveGrant();
    expect(saved.status()).toBe(200);
    expect(saved.request().postDataJSON()).toMatchObject({
      expectedPermissions: ['server.view', 'power.start'],
    });
    expect(changes).toBe(2);
    await member.goto(path);
    await expect(member.getByRole('tab', { name: 'Console' })).toBeVisible();
    await expect(member.getByText('Live', { exact: true }).first()).toBeVisible();
    expect(readySessions).toBe(1);

    await row.getByRole('button', { name: /^\d+ permissions$/ }).click();
    await expect(consoleRead).toBeChecked();
    await consoleRead.press('Space');
    await expect(consoleRead).not.toBeChecked();
    expect((await saveGrant()).status()).toBe(200);
    await expect(monitor).toBeVisible();
    await expect(member.getByRole('tab', { name: 'Console' })).toHaveCount(0);
    await expect(member.getByRole('tab', { name: 'Players' })).toHaveCount(0);
    expect(changes).toBe(3);
  } finally {
    owner.off('request', count);
    await member.close();
    await owner.goto('/');
    try {
      await platter.deleteServer(id);
    } finally {
      await account.remove();
    }
  }
});
