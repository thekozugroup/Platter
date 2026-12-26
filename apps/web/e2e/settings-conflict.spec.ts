import { expect, signIn, test } from './support/fixtures';

test('a settings draft survives another edit, ignores power changes and closes on access loss', async ({
  page,
  platter,
}) => {
  const account = await platter.createMember();
  let id: string | undefined;
  try {
    id = await platter.createValheim();
    const grant = await platter.inviteEditor(id, account.email);
    const before = await platter.server(id);
    expect(before.variables.SERVER_PASS).toBe('[redacted]');
    expect(before.status).toBe('provisioning');
    expect(before.settingsRevision).toBeTruthy();

    await signIn(page, account);
    await page.goto('/servers/' + id + '/settings');
    const name = page.getByRole('textbox', { name: /Server name/ });
    const admins = page.getByRole('textbox', { name: /Admins/ });
    const save = page.getByRole('button', { name: 'Save settings', exact: true });
    const submit = async (value: string, expectedSettingsRevision: string | undefined) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/v1/servers/' + id) && r.request().method() === 'PATCH',
        ),
        save.click(),
      ]);
      // No password placeholders, access lists, status or unrelated fields.
      expect(response.request().postDataJSON()).toEqual({
        expectedSettingsRevision,
        variables: { SERVER_NAME: value },
      });
      return response.status();
    };
    await expect(name).toHaveValue('North shore');
    await expect(admins).toHaveValue(before.variables.ADMINLIST_IDS!);
    await name.fill('East shore');

    // A second authenticated session saves through the public API.
    const owner = await platter.changeGameSettings(id, { SERVER_NAME: 'West shore' });
    expect(owner.settingsRevision).not.toBe(before.settingsRevision);
    expect(await submit('East shore', before.settingsRevision)).toBe(409);
    await expect(page.getByText('Settings changed while you were editing')).toBeVisible();
    await expect(name).toHaveValue('East shore');
    await expect(save).toBeDisabled();
    expect((await platter.server(id)).variables.SERVER_NAME).toBe('West shore');

    await page.getByRole('button', { name: 'Discard draft and reload' }).press('Enter');
    await expect(page.getByRole('heading', { name: 'Valheim settings' })).toBeFocused();
    await expect(name).toHaveValue('West shore');
    await name.fill('South shore');
    // Startup and shutdown change runtime fields, not the edit's precondition.
    const started = await platter.setPower(id, 'start');
    expect(['starting', 'running']).toContain(started.status);
    expect(started.settingsRevision).toBe(owner.settingsRevision);
    const stopped = await platter.setPower(id, 'stop');
    expect(stopped.status).toBe('offline');
    expect(stopped.settingsRevision).toBe(owner.settingsRevision);
    expect(await submit('South shore', owner.settingsRevision)).toBe(200);
    await expect(page.getByText('Settings saved', { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    const saved = await platter.server(id);
    expect(saved.status).toBe('offline');
    expect(saved.variables).toEqual({ ...before.variables, SERVER_NAME: 'South shore' });

    await name.fill('No longer allowed');
    await platter.setGrant(id, grant, ['server.view']);
    expect(await submit('No longer allowed', saved.settingsRevision)).toBe(403);
    await expect(page.getByRole('heading', { name: 'Current settings' })).toBeVisible();
    await expect(save).toHaveCount(0);
    await expect(admins).toHaveCount(0);
    await expect(page.getByText(before.variables.ADMINLIST_IDS!)).toHaveCount(0);
    expect((await platter.server(id)).variables).toEqual(saved.variables);
  } finally {
    await page.close();
    try {
      if (id) await platter.deleteServer(id);
    } finally {
      await account.remove();
    }
  }
});
