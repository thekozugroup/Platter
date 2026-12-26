import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { RUN_SUBUSER_PERMISSIONS, SERVER_PERMISSIONS } from '@platter/shared';
import { SettingsPage } from '@/pages/server/SettingsPage';
import { AdvancedModeProvider } from '@/lib/advanced-mode';
import { createQueryClient } from '@/lib/query';
import { api, ApiError } from '@/lib/api-client';
import { queryKeys } from '@/lib/query';

const { scope, auth } = vi.hoisted(() => ({
  auth: { user: { id: 'member' }, isAdmin: false },
  scope: {
    server: {
      id: 'srv_1',
      settingsRevision: 'A'.repeat(43) as string | undefined,
      ownerId: 'owner',
      name: 'Juniper',
      description: 'Weekly build',
      status: 'crashed',
      blueprintKey: 'minecraft-java',
      permissions: [] as string[],
      variables: {
        MOTD: 'Hello',
        SECRET: 'hidden',
        PASSWORD: 'never reveal',
        PRIVATE: 'redaction',
      },
      redactedVariables: ['PRIVATE'],
      limits: { memoryMb: 4096, diskMb: 10240, cpuCores: 2 },
      autoStart: true,
      autoRestart: false,
    },
    blueprint: {
      name: 'Test',
      variables: [
        { key: 'MOTD', label: 'Welcome message', type: 'string', default: '', options: [] },
        { key: 'SECRET', label: 'Hidden', hidden: true },
        { key: 'PASSWORD', label: 'Password', type: 'password', options: [] },
        { key: 'PRIVATE', label: 'Private', type: 'string', options: [] },
      ],
    } as unknown,
  },
}));
vi.mock('@/pages/server/ServerLayout', () => ({ useServerScope: () => scope }));
vi.mock('@/lib/auth', () => ({ useAuth: () => auth }));
vi.mock('@/components/ui/toast', () => ({ toast: { create: vi.fn() } }));

function setup(permissions: string[], role = 'member', rows: unknown[] = []) {
  auth.user = { id: role };
  auth.isAdmin = role === 'admin';
  scope.server.permissions = permissions;
  const handlers = vi.spyOn(api, 'get').mockResolvedValue(rows);
  const client = createQueryClient();
  const view = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AdvancedModeProvider>
          <SettingsPage />
        </AdvancedModeProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const entry = render(view());
  return {
    handlers,
    client,
    update(next: string[]) {
      scope.server.permissions = next;
      entry.rerender(view());
    },
  };
}
afterEach(() => vi.restoreAllMocks());

describe('Settings access', () => {
  it('keeps a draft through status-only refetches and requires explicit discard after a conflicting save', async () => {
    const user = userEvent.setup();
    const original = { ...scope.server };
    const blueprint = scope.blueprint;
    scope.blueprint = {
      name: 'Test',
      minMemoryMb: 1024,
      recommendedMemoryMb: 4096,
      minDiskMb: 4096,
      variables: [],
    };
    const patch = vi
      .spyOn(api, 'patch')
      .mockRejectedValue(
        new ApiError({ code: 'conflict', status: 409, message: 'Refresh before saving again.' }),
      );
    const permissions = ['server.view', 'server.update'];
    try {
      const { update } = setup(permissions);
      const name = screen.getByRole('textbox', { name: 'Name' });
      const description = screen.getByRole('textbox', { name: 'Description' });
      const save = screen.getByRole('button', { name: 'Save changes' });
      await user.type(name, ' East');
      await user.type(description, '!');
      scope.server.status = 'running';
      update(permissions);
      expect(name).toHaveValue('Juniper East');
      await user.click(save);
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith('/servers/srv_1', {
          expectedSettingsRevision: original.settingsRevision,
          name: 'Juniper East',
          description: 'Weekly build!',
        }),
      );
      expect(name).toHaveValue('Juniper East');
      scope.server.settingsRevision = 'B'.repeat(43);
      scope.server.name = 'Juniper West';
      update(permissions);
      expect(screen.getByText(/settings changed while you were editing/i)).toBeVisible();
      expect(name).toHaveValue('Juniper East');
      expect(save).toBeDisabled();
      await user.click(save);
      expect(patch).toHaveBeenCalledOnce();
      await user.click(screen.getByRole('button', { name: /Discard draft/ }));
      expect(screen.getByRole('heading', { name: 'Name and description' })).toHaveFocus();
      expect(name).toHaveValue('Juniper West');
      expect(description).toHaveValue('Weekly build');
    } finally {
      Object.assign(scope.server, original);
      scope.blueprint = blueprint;
    }
  });

  it('blocks settings without a revision and forgets private drafts when edit access is lost', async () => {
    const user = userEvent.setup();
    const original = { ...scope.server };
    const blueprint = scope.blueprint;
    scope.blueprint = {
      name: 'Test',
      minMemoryMb: 1024,
      recommendedMemoryMb: 4096,
      minDiskMb: 4096,
      variables: [
        {
          key: 'PASSWORD',
          label: 'Game password',
          type: 'password',
          default: '',
          options: [],
          pattern: null,
          max: 128,
        },
      ],
    };
    const permissions = ['server.view', 'server.update'];
    scope.server.settingsRevision = undefined;
    scope.server.variables = { ...original.variables, PASSWORD: '[redacted]' };
    scope.server.redactedVariables = ['PASSWORD'];
    try {
      const { update } = setup(permissions);
      expect(screen.getByText(/Refresh to edit settings/)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
      scope.server.settingsRevision = original.settingsRevision;
      update(permissions);
      const password = () => screen.getByLabelText('Game password');
      await user.clear(password());
      await user.type(password(), 'draft value');
      scope.server.settingsRevision = 'C'.repeat(43);
      update(permissions);
      expect(password()).toHaveValue('draft value');
      expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
      update(['server.view']);
      expect(screen.queryByLabelText('Game password')).toBeNull();
      update(permissions);
      expect(password()).toHaveValue('[redacted]');
      expect(screen.queryByRole('button', { name: /Discard draft/ })).toBeNull();
    } finally {
      Object.assign(scope.server, original);
      scope.blueprint = blueprint;
    }
  });

  it('applies a startup change without silently rebasing a draft in another card', async () => {
    const user = userEvent.setup();
    const original = { ...scope.server };
    const blueprint = scope.blueprint;
    scope.blueprint = {
      name: 'Test',
      minMemoryMb: 1024,
      recommendedMemoryMb: 4096,
      minDiskMb: 4096,
      variables: [],
    };
    const permissions = ['server.view', 'server.update'];
    const patch = vi
      .spyOn(api, 'patch')
      .mockResolvedValue({ ...scope.server, autoStart: false, settingsRevision: 'D'.repeat(43) });
    try {
      const { update } = setup(permissions);
      await user.type(screen.getByRole('textbox', { name: 'Name' }), ' East');
      await user.click(screen.getByRole('checkbox', { name: 'Start with Platter' }));
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith('/servers/srv_1', {
          expectedSettingsRevision: original.settingsRevision,
          autoStart: false,
        }),
      );
      scope.server.settingsRevision = 'D'.repeat(43);
      scope.server.autoStart = false;
      update(permissions);
      expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Juniper East');
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
      expect(patch).toHaveBeenCalledOnce();
    } finally {
      Object.assign(scope.server, original);
      scope.blueprint = blueprint;
    }
  });

  it('sends just the changed slider, even if another limit exceeds the fallback range', async () => {
    const user = userEvent.setup();
    const limits = scope.server.limits;
    const blueprint = scope.blueprint;
    const patch = vi.spyOn(api, 'patch').mockResolvedValue(scope.server);
    scope.server.limits = { ...limits, diskMb: 512_000 };
    scope.blueprint = {
      name: 'Test',
      minMemoryMb: 1024,
      recommendedMemoryMb: 4096,
      minDiskMb: 4096,
      variables: [],
    };
    try {
      setup(['server.view', 'server.update']);
      const memory = await screen.findByRole('slider', { name: 'Memory' }, { timeout: 5000 });
      act(() => memory.focus());
      await user.keyboard('{ArrowRight}');
      await user.click(screen.getByRole('button', { name: 'Save limits' }));
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith('/servers/srv_1', {
          expectedSettingsRevision: scope.server.settingsRevision,
          limits: { memoryMb: 4352 },
        }),
      );
    } finally {
      scope.server.limits = limits;
      scope.blueprint = blueprint;
    }
  });

  it('does not submit a masked password on unrelated edits, and sends an intentional clear', async () => {
    const user = userEvent.setup();
    const original = { ...scope.server };
    const blueprint = scope.blueprint;
    const patch = vi.spyOn(api, 'patch').mockResolvedValue(scope.server);
    scope.server.variables = { ...original.variables, PASSWORD: '[redacted]' };
    scope.server.redactedVariables = ['PASSWORD'];
    scope.blueprint = {
      name: 'Test',
      minMemoryMb: 1024,
      recommendedMemoryMb: 4096,
      minDiskMb: 4096,
      variables: [
        {
          key: 'MOTD',
          label: 'Welcome message',
          type: 'string',
          default: '',
          options: [],
          pattern: null,
          max: null,
        },
        {
          key: 'PASSWORD',
          label: 'Game password',
          type: 'password',
          default: '',
          options: [],
          pattern: null,
          max: 128,
        },
      ],
    };
    try {
      const edit = ['server.view', 'server.update'];
      const { update } = setup(edit);
      await user.type(screen.getByRole('textbox', { name: /Welcome message/ }), '!');
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith('/servers/srv_1', {
          expectedSettingsRevision: scope.server.settingsRevision,
          variables: { MOTD: 'Hello!' },
        }),
      );
      scope.server.variables = { ...scope.server.variables, MOTD: 'Hello!' };
      update(edit);
      const password = screen.getByLabelText('Game password');
      await user.clear(password);
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() =>
        expect(patch).toHaveBeenLastCalledWith('/servers/srv_1', {
          expectedSettingsRevision: scope.server.settingsRevision,
          variables: { PASSWORD: '' },
        }),
      );
    } finally {
      Object.assign(scope.server, original);
      scope.blueprint = blueprint;
    }
  });

  it('shows read-only values without offering edits or requesting the collaborator list', () => {
    const { handlers } = setup(['server.view', 'settings.read', 'settings.write']);
    const current = screen.getByRole('region', { name: 'Current settings' });
    expect(current).toHaveTextContent('Weekly build');
    expect(current).toHaveTextContent('Hello');
    expect(current).not.toHaveTextContent(/hidden|never reveal|redaction/);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(handlers).not.toHaveBeenCalled();
  });
  it('never edits or echoes a masked player access list, and permits explicit changes once visible', async () => {
    const user = userEvent.setup();
    const original = { ...scope.server };
    const blueprint = scope.blueprint;
    const patch = vi.spyOn(api, 'patch').mockResolvedValue(scope.server);
    const variable = (key: string, label: string) => ({
      key,
      label,
      type: 'string',
      default: '',
      options: [],
      max: null,
      pattern: null,
    });
    scope.blueprint = {
      minMemoryMb: 1024,
      recommendedMemoryMb: 4096,
      minDiskMb: 4096,
      variables: [variable('MOTD', 'Welcome message'), variable('OPS', 'Operators')],
    };
    const edit = ['server.view', 'server.update'];
    try {
      const redacted = { ...original.variables, OPS: '[redacted]' };
      scope.server.variables = redacted;
      scope.server.redactedVariables = ['OPS'];
      const { update } = setup(edit);
      const operators = () => screen.queryByRole('textbox', { name: /Operators/ });
      expect(operators()).toBeNull();
      await user.type(screen.getByRole('textbox', { name: /Welcome message/ }), '!');
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() =>
        expect(patch).toHaveBeenCalledWith('/servers/srv_1', {
          expectedSettingsRevision: scope.server.settingsRevision,
          variables: { MOTD: 'Hello!' },
        }),
      );
      scope.server.redactedVariables = [];
      const current = { ...original.variables, OPS: 'Ada' };
      scope.server.variables = current;
      update(edit);
      expect(operators()).toHaveValue('Ada');
      await user.type(screen.getByRole('textbox', { name: /Operators/ }), ',Bea');
      scope.server.redactedVariables = ['OPS'];
      scope.server.variables = redacted;
      update(['server.view']);
      expect(screen.getByRole('region', { name: 'Current settings' })).not.toHaveTextContent(
        /Ada|Bea|redacted/,
      );
      scope.server.redactedVariables = [];
      const changed = { ...original.variables, OPS: 'Cam' };
      scope.server.variables = changed;
      update(edit);
      expect(operators()).toHaveValue('Cam');
      await user.clear(screen.getByRole('textbox', { name: /Operators/ }));
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() =>
        expect(patch).toHaveBeenLastCalledWith('/servers/srv_1', {
          expectedSettingsRevision: scope.server.settingsRevision,
          variables: { OPS: '' },
        }),
      );
      expect(patch).toHaveBeenCalledTimes(2);
    } finally {
      scope.blueprint = blueprint;
      Object.assign(scope.server, original);
    }
  });
  it('gives Edit access to settings and reinstall without granting membership management or deletion', () => {
    const original = scope.blueprint;
    scope.blueprint = undefined;
    try {
      const { handlers } = setup(['server.view', 'server.update']);
      expect(screen.getByText('Name and description')).toBeVisible();
      expect(screen.getByText('Starting and restarting')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Reinstall Juniper' })).toBeVisible();
      expect(screen.queryByText('People')).toBeNull();
      expect(screen.queryByText('Delete this server')).toBeNull();
      expect(handlers).not.toHaveBeenCalled();
    } finally {
      scope.blueprint = original;
    }
  });
  it.each(['owner', 'admin'])('loads the access list for a server %s', async (role) => {
    const { handlers } = setup(['server.view'], role);
    expect(screen.getByText('People')).toBeVisible();
    await waitFor(() =>
      expect(handlers.mock.calls.some(([path]) => path === '/servers/srv_1/subusers')).toBe(true),
    );
  });
  it('drops an open Delete dialog on revocation and does not resurrect it', async () => {
    const user = userEvent.setup();
    const { update } = setup(['server.view', 'server.delete']);
    await user.click(screen.getByRole('button', { name: 'Delete Juniper' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    update(['server.view']);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    update(['server.view', 'server.delete']);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

const member = (permissions: string[]) => ({
  id: 'sub1',
  userId: 'user1',
  username: 'sam',
  displayName: 'Sam Taylor',
  avatarColor: '#146346',
  createdAt: '2026-02-02T08:00:00.000Z',
  email: 'sam@example.test',
  permissions,
});
const openAccess = async (permissions: string[]) => {
  const user = userEvent.setup();
  const context = setup(['server.view'], 'owner', [member(permissions)]);
  const toggle = await screen.findByRole('button', { name: /^\d+ permissions?$/ });
  await user.click(toggle);
  return { user, toggle, ...context };
};

describe('Collaborator access', () => {
  it('starts with View server only and resets to it after an intentional higher-access invitation', async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, 'post').mockResolvedValue(member([...RUN_SUBUSER_PERMISSIONS]));
    setup(['server.view'], 'owner');
    const view = screen.getByRole('radio', { name: /View server/ });
    expect(view).toBeChecked();
    expect(screen.getByText(/See the address, status/)).toBeVisible();
    await user.click(screen.getByText('Can run it'));
    expect(screen.getByText(/Files and backups can be downloaded/)).toHaveTextContent(
      /private messages.*administrator access.*player history and banned IP addresses/,
    );
    const input = screen.getByRole('textbox', { name: /Invite by email/ });
    await user.type(input, 'sam@example.test');
    await user.click(screen.getByRole('button', { name: 'Add them' }));
    await waitFor(() => expect(view).toBeChecked());
    expect(post).toHaveBeenCalledWith('/servers/srv_1/subusers', {
      email: 'sam@example.test',
      permissions: RUN_SUBUSER_PERMISSIONS,
    });
    expect(input).toHaveValue('');
    expect(screen.queryByText(/Files and backups can be downloaded/)).toBeNull();
    await user.type(input, 'other@example.test');
    await user.click(screen.getByRole('button', { name: 'Add them' }));
    await waitFor(() =>
      expect(post).toHaveBeenLastCalledWith('/servers/srv_1/subusers', {
        email: 'other@example.test',
        permissions: ['server.view'],
      }),
    );
  });

  it.each([
    ['server.view', 'console.read', 'backups.read'],
    RUN_SUBUSER_PERMISSIONS.filter((permission) => permission !== 'players.read'),
    SERVER_PERMISSIONS.filter(
      (permission) => permission !== 'server.delete' && permission !== 'players.read',
    ),
  ])('shows older grants as custom access without migrating them (%#)', async (...permissions) => {
    const patch = vi.spyOn(api, 'patch');
    await openAccess(permissions);
    expect(screen.getByText(/Custom access/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Backups View' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Console Read' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Players View records' })).not.toBeChecked();
    expect(
      screen.getByRole('checkbox', { name: 'Players View records' }),
    ).toHaveAccessibleDescription(/player history.*banned IP addresses/);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(permissions.length);
    expect(screen.getByText(/can be downloaded and may contain passwords/)).toHaveTextContent(
      /Console logs/,
    );
    expect(patch).not.toHaveBeenCalled();
  });

  it('does not rewrite an unrecognized grant through an older picker', async () => {
    const patch = vi.spyOn(api, 'patch');
    await openAccess(['server.view', 'future.permission']);
    expect(screen.getByRole('alert')).toHaveTextContent(/permissions are unknown/);
    expect(screen.getAllByRole('radiogroup')).toHaveLength(1);
    expect(patch).not.toHaveBeenCalled();
  });
});

describe('Changing an existing grant', () => {
  const save = () => screen.getByRole('button', { name: 'Save access' });
  it('keeps choices local until saved and submits the exact original grant once', async () => {
    let finish!: (row: ReturnType<typeof member>) => void;
    const patch = vi.spyOn(api, 'patch').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { user, toggle, handlers, client } = await openAccess(['server.view']);
    const row = within(toggle.closest('li')!);
    expect(save()).toBeDisabled();
    await user.click(row.getByText('Can run it'));
    expect(save()).toHaveAccessibleDescription(/private messages.*banned IP addresses/);
    expect(patch).not.toHaveBeenCalled();
    const submit = save();
    act(() => {
      submit.click();
      submit.click();
    });
    await waitFor(() => expect(patch).toHaveBeenCalledOnce());
    expect(patch).toHaveBeenCalledWith('/servers/srv_1/subusers/sub1', {
      permissions: RUN_SUBUSER_PERMISSIONS,
      expectedPermissions: ['server.view'],
    });
    expect(client.getQueryData(queryKeys.servers.subusers('srv_1'))).toEqual([
      member(['server.view']),
    ]);
    expect(submit).toHaveAttribute('aria-busy', 'true');
    expect(row.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const changed = member([...RUN_SUBUSER_PERMISSIONS]);
    handlers.mockResolvedValue([changed]);
    finish(changed);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(client.getQueryData(queryKeys.servers.subusers('srv_1'))).toEqual([changed]);
    expect(patch).toHaveBeenCalledOnce();
  });
  it('cancels edits without sending a request and preserves the original custom choices', async () => {
    const patch = vi.spyOn(api, 'patch');
    const { user, toggle } = await openAccess(['server.view', 'console.read', 'backups.read']);
    await user.click(screen.getByRole('checkbox', { name: 'Backups View' }));
    expect(save()).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(toggle);
    expect(screen.getByRole('checkbox', { name: 'Backups View' })).toBeChecked();
    expect(save()).toBeDisabled();
    expect(patch).not.toHaveBeenCalled();
  });
  it('blocks a stale save after a background change', async () => {
    const patch = vi.spyOn(api, 'patch');
    const { user, toggle, client } = await openAccess(['server.view']);
    await user.click(within(toggle.closest('li')!).getByText('Can run it'));
    act(() => {
      client.setQueryData(queryKeys.servers.subusers('srv_1'), [
        member(['server.view', 'files.read']),
      ]);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Access changed/);
    expect(screen.queryByRole('button', { name: 'Save access' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reload access' }));
    expect(screen.getByRole('checkbox', { name: 'Files Read' })).toBeChecked();
    expect(save()).toBeDisabled();
    expect(patch).not.toHaveBeenCalled();
  });
  it('requires a fresh review after conflict, then preserves the new grant when adding one right', async () => {
    const patch = vi
      .spyOn(api, 'patch')
      .mockRejectedValueOnce(new ApiError({ status: 409, code: 'conflict', message: 'Changed' }))
      .mockResolvedValueOnce(member(['server.view', 'power.start', 'console.read']));
    const { user, toggle, handlers } = await openAccess(['server.view']);
    await user.click(within(toggle.closest('li')!).getByText('Can run it'));
    handlers.mockResolvedValue([member(['server.view', 'power.start'])]);
    await user.click(save());
    await user.click(await screen.findByRole('button', { name: 'Reload access' }));
    expect(save()).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Power Start' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Console Read' }));
    expect(patch).toHaveBeenCalledOnce();
    await user.click(save());
    await waitFor(() =>
      expect(patch).toHaveBeenLastCalledWith('/servers/srv_1/subusers/sub1', {
        permissions: ['server.view', 'power.start', 'console.read'],
        expectedPermissions: ['server.view', 'power.start'],
      }),
    );
  });
});
