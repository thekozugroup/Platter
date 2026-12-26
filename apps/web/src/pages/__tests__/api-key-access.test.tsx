import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ApiKeysCard } from '@/pages/account/ProfilePage';
import { createQueryClient } from '@/lib/query';
import { api } from '@/lib/api-client';

const token = 'test-only-placeholder';
const created = { id: 'issued', token, name: 'Telemetry', expiresAt: '2032-03-14T14:30:00Z' };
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
    lifetime: screen.getByRole('combobox', { name: 'Key lifetime' }),
    field: screen.getByRole('textbox', { name: /New key name/ }),
    create: screen.getByRole('button', { name: 'Create key' }),
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('API key access', () => {
  it('starts with server.view only, preserves the single copy and leaves the token out of the query caches', async () => {
    const { client, post, user, field, create } = setup();
    expect(create).toBeDisabled();
    expect(screen.getByRole('radio', { name: /^View servers/ })).toBeChecked();
    await user.type(field, '  Telemetry ');
    await user.click(create);
    await screen.findByDisplayValue(token);
    expect(screen.getByText('Copy this token now')).toHaveFocus();
    expect(post).toHaveBeenCalledExactlyOnceWith('/auth/keys', {
      name: 'Telemetry',
      scopes: ['server.view'],
      expiresInDays: 90,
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
    expect(screen.queryByDisplayValue(token)).toBeNull();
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
      await screen.findByDisplayValue(token);
      expect(post).toHaveBeenCalledExactlyOnceWith('/auth/keys', {
        name: 'Telemetry',
        scopes,
        expiresInDays: 90,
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
    await screen.findByDisplayValue(token);
    await user.click(screen.getByRole('button', { name: 'Revoke Telemetry' }));
    await waitFor(() => expect(screen.queryByDisplayValue(token)).toBeNull());
    expect(revoke).toHaveBeenCalledWith('/auth/keys/issued');
  });

  it.each([
    ['1', 1],
    ['7', 7],
    ['30', 30],
    ['365', 365],
    ['never', null],
  ] as const)('sends the selected lifetime %s and resets after issue', async (value, days) => {
    const { post, field, create, user, lifetime } = setup();
    expect(lifetime).toHaveValue('90');
    await user.type(field, 'Trial');
    await user.selectOptions(lifetime, value);
    if (days === null) expect(lifetime).toHaveAccessibleDescription(/until you revoke/);
    expect(post).not.toHaveBeenCalled();
    await user.click(create);
    await screen.findByDisplayValue(token);
    expect(post).toHaveBeenCalledExactlyOnceWith('/auth/keys', {
      name: 'Trial',
      scopes: ['server.view'],
      expiresInDays: days,
    });
    expect(lifetime).toHaveValue('90');
  });

  it('only accepts custom whole days within the API limits', async () => {
    const { post, field, create, user, lifetime } = setup();
    await user.type(field, 'Import');
    await user.selectOptions(lifetime, 'custom');
    const days = screen.getByRole('textbox', { name: 'Days until expiry' });
    expect(create).toBeDisabled();
    for (const invalid of ['0', '-1', '1.5', '1e2', '3651']) {
      await user.clear(days);
      await user.type(days, invalid + '{Enter}');
      expect(create).toBeDisabled();
      expect(days).toHaveAttribute('aria-invalid', 'true');
    }
    expect(post).not.toHaveBeenCalled();
    await user.clear(days);
    await user.type(days, '3650');
    await user.click(create);
    await screen.findByDisplayValue(token);
    expect(post).toHaveBeenCalledExactlyOnceWith('/auth/keys', {
      name: 'Import',
      scopes: ['server.view'],
      expiresInDays: 3650,
    });
    expect(days).not.toBeInTheDocument();
  });

  it('shows exact deadlines and updates at expiry, over long sleeps and on focus', async () => {
    const first = '2028-11-05T05:30:37Z';
    const second = '2029-01-01T01:30:02Z';
    const row = { prefix: 'demo', scopes: ['server.view'] };
    setup([
      { ...row, id: 'one', name: 'Short', expiresAt: first },
      { ...row, id: 'two', name: 'Long', expiresAt: second },
      { ...row, id: 'three', name: 'Permanent', expiresAt: null },
    ]);
    await screen.findByText('Short');
    const expiry = (stamp: string) =>
      document.querySelector('time[datetime="' + stamp + '"]')?.parentElement;
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(first) - 1000);
    const wake = () => window.dispatchEvent(new Event('focus'));
    act(() => {
      wake();
    });
    expect(expiry(first)).toHaveTextContent(/^Expires /);
    expect(expiry(second)).toHaveTextContent(/^Expires /);
    expect(screen.getByText('Permanent').parentElement).toHaveTextContent('No expiry');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(expiry(first)).toHaveTextContent(/^Expired /);
    act(() => {
      vi.advanceTimersByTime(30 * 86_400_000);
    });
    expect(expiry(second)).toHaveTextContent(/^Expires /);
    act(() => {
      vi.setSystemTime(Date.parse(second));
      wake();
    });
    expect(expiry(second)).toHaveTextContent(/^Expired /);
  });

  it('blocks duplicate activation through retries and only shows copy feedback without token data', async () => {
    const { post, field, create, user, lifetime } = setup();
    let done!: (result: typeof created) => void;
    post.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(
      new Promise<typeof created>((resolve) => {
        done = resolve;
      }),
    );
    await user.type(field, 'Telemetry');
    await user.selectOptions(lifetime, '7');
    await user.click(create);
    await waitFor(() => expect(create).toHaveAttribute('aria-busy', 'false'));
    expect(lifetime).toHaveValue('7');
    act(() => {
      create.click();
      create.click();
    });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(lifetime).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(post).toHaveBeenCalledTimes(2);
    done(created);
    const value = await screen.findByRole('textbox', { name: 'API token' });
    expect(value).toHaveAttribute('readonly');
    expect(value.closest('[aria-live],[role=status],[role=alert]')).toBeNull();
    const copy = screen.getByRole('button', { name: 'Copy API token' });
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('denied'));
    await user.click(copy);
    expect(write).toHaveBeenCalledWith(token);
    expect(screen.getByRole('status')).toHaveTextContent('Token copied.');
    await user.click(copy);
    expect(screen.getByRole('status')).toHaveTextContent(/copy it manually/);
    expect(screen.getByRole('status')).not.toHaveTextContent(token);
    expect(value).toHaveFocus();
    expect((value as HTMLTextAreaElement).selectionEnd).toBe(token.length);
  });

  it('waits for revocation before accepting another click and returns focus to the form', async () => {
    const row = {
      id: 'aaa',
      name: 'Trial',
      prefix: 'sample',
      expiresAt: null,
      scopes: ['server.view'],
    };
    const { revoke, field } = setup([row]);
    let finish!: () => void;
    revoke.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const remove = await screen.findByRole('button', { name: 'Revoke Trial' });
    expect(remove).toHaveAccessibleDescription(/sample/);
    remove.focus();
    act(() => {
      remove.click();
      remove.click();
    });
    await waitFor(() => expect(remove).toHaveAttribute('aria-busy', 'true'));
    expect(revoke).toHaveBeenCalledOnce();
    finish();
    await waitFor(() => expect(field).toHaveFocus());
  });
});
