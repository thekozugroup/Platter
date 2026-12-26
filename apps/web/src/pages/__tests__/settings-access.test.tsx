import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { SettingsPage } from '@/pages/server/SettingsPage';
import { AdvancedModeProvider } from '@/lib/advanced-mode';
import { createQueryClient } from '@/lib/query';
import { api } from '@/lib/api-client';

const { scope, auth } = vi.hoisted(() => ({
  auth: { user: { id: 'member' }, isAdmin: false },
  scope: {
    server: {
      id: 'srv_1',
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

function setup(permissions: string[], role = 'member') {
  auth.user = { id: role };
  auth.isAdmin = role === 'admin';
  scope.server.permissions = permissions;
  const handlers = vi.spyOn(api, 'get').mockResolvedValue([]);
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
    update(next: string[]) {
      scope.server.permissions = next;
      entry.rerender(view());
    },
  };
}
afterEach(() => vi.restoreAllMocks());

describe('Settings access', () => {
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
