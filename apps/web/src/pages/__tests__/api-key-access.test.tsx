import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ApiKeysCard } from '@/pages/account/ProfilePage';
import { createQueryClient } from '@/lib/query';
import { api } from '@/lib/api-client';

const token = 'test-only-placeholder';
const created = { id: 'issued', token, name: 'Telemetry' };
function setup(keys: unknown[] = []) {
  const user = userEvent.setup();
  const client = createQueryClient();
  vi.spyOn(api, 'get').mockResolvedValue(keys);
  const post = vi.spyOn(api, 'post').mockResolvedValue(created);
  const revoke = vi.spyOn(api, 'delete').mockResolvedValue({ ok: true });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ApiKeysCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    post,
    revoke,
    user,
    field: screen.getByRole('textbox', { name: /New key name/ }),
    create: screen.getByRole('button', { name: 'Create key' }),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
});

describe('API key access', () => {
  it('starts with server.view only, preserves the single copy and leaves the token out of the query caches', async () => {
    const { client, post, user, field, create } = setup();
    expect(create).toBeDisabled();
    expect(screen.getByRole('radio', { name: /^View servers/ })).toBeChecked();
    await user.type(field, '  Telemetry ');
    await user.click(create);
    await screen.findByText(token);
    expect(screen.getByText('Copy this token now')).toHaveFocus();
    expect(post).toHaveBeenCalledExactlyOnceWith('/auth/keys', {
      name: 'Telemetry',
      scopes: ['server.view'],
      expiresInDays: null,
    });
    expect(
      client
        .getMutationCache()
        .getAll()
        .some((item) => JSON.stringify(item.state)?.includes(token)),
    ).toBe(false);
    expect(
      client
        .getQueryCache()
        .getAll()
        .some((item) => JSON.stringify(item.state)?.includes(token)),
    ).toBe(false);
    await user.type(field, 'Second{Enter}');
    expect(create).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByText(token)).toBeNull();
    expect(field).toHaveFocus();
    expect(create).toBeEnabled();
  });

  it.each([
    [/Read and diagnose/, ['server.view', 'console.read']],
    [/Download files and backups/, ['server.view', 'files.read', 'backups.read']],
    [
      /Operate/,
      [
        'server.view',
        'players.read',
        'console.read',
        'console.write',
        'files.read',
        'backups.read',
        'backups.create',
        'schedules.read',
        'power.start',
        'power.stop',
        'power.restart',
        'ai.use',
      ],
    ],
    [/Everything this account can do/, []],
  ] as const)(
    'requires explicit submission for %s and resets the next key to view',
    async (name, scopes) => {
      const { user, post, field, create } = setup();
      await user.type(field, 'Telemetry');
      await user.click(screen.getByRole('radio', { name }));
      expect(post).not.toHaveBeenCalled();
      await user.click(create);
      await screen.findByText(token);
      expect(post).toHaveBeenCalledExactlyOnceWith('/auth/keys', {
        name: 'Telemetry',
        scopes,
        expiresInDays: null,
      });
      await waitFor(() =>
        expect(screen.getByRole('radio', { name: /^View servers/ })).toBeChecked(),
      );
      await user.click(screen.getByRole('button', { name: 'I have saved it' }));
      expect(field).toHaveValue('');
    },
  );

  it('distinguishes unrestricted keys from denied, legacy and scoped records', async () => {
    const { user } = setup([
      { id: 'a', name: 'Automation', prefix: 'prefix1', unrestricted: true, scopes: [] },
      { id: 'b', name: 'Legacy', prefix: 'prefix2', unrestricted: false, scopes: [] },
      {
        id: 'c',
        name: 'Reports',
        prefix: 'prefix3',
        unrestricted: false,
        scopes: ['server.view', 'console.read'],
      },
      { id: 'd', name: 'Old', prefix: 'prefix4', scopes: [] },
    ]);
    expect(await screen.findByText('Unrestricted access')).toBeVisible();
    expect(screen.getByText('No recognized permissions')).toBeVisible();
    expect(screen.getByText(/Check permissions with the current/)).toBeVisible();
    await user.click(screen.getByText('2 permissions'));
    expect(screen.getByText('console.read')).toBeVisible();
  });

  it('drops the one-time display when the user revokes that key', async () => {
    const { user, field, create, revoke } = setup([
      {
        id: 'issued',
        name: 'Telemetry',
        prefix: 'test',
        scopes: ['server.view'],
        unrestricted: false,
      },
    ]);
    await user.type(field, 'Telemetry');
    await user.click(create);
    await screen.findByText(token);
    await user.click(screen.getByRole('button', { name: 'Revoke Telemetry' }));
    await waitFor(() => expect(screen.queryByText(token)).toBeNull());
    expect(revoke).toHaveBeenCalledWith('/auth/keys/issued');
  });
});
