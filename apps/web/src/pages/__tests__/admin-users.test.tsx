import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { User } from '@platter/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api-client.js';
import { createQueryClient, queryKeys } from '@/lib/query.js';
import { UsersPage } from '@/pages/admin/UsersPage';

const { auth } = vi.hoisted(() => ({ auth: { user: { id: 'me', role: 'owner' } } }));
vi.mock('@/lib/auth.js', () => ({ useAuth: () => auth }));
vi.mock('@/hooks', async () => import('@/hooks/use-users'));
vi.mock('@/components/ui/toast', () => ({ toast: { create: vi.fn() } }));
const owner: User = {
  id: 'me',
  email: 'me@example.test',
  username: 'first',
  displayName: 'First',
  avatarColor: '#000000',
  totpEnabled: false,
  createdAt: '2026-03-12T00:00:00Z',
  lastLoginAt: null,
  suspended: false,
  role: 'owner',
  serverCount: 0,
};
const former: User = {
  ...owner,
  id: 'other',
  username: 'other',
  displayName: 'Other',
  email: 'other@example.test',
  suspended: true,
};
const target: User = {
  ...owner,
  id: 'member',
  username: 'member',
  displayName: 'Sample',
  email: 'member@example.test',
  role: 'member',
  serverCount: 1,
};
const placeholder = 'example-fixture-input';
// A nested alert can be visible before Ark moves pointer events from
// the underlying form. Keep real clicks, including user-event's checks.
async function activeDialog(role: 'dialog' | 'alertdialog') {
  const dialog = await screen.findByRole(role);
  await waitFor(() => expect(dialog.style.pointerEvents).toBe('auto'));
  return within(dialog);
}
function setup(active = 1, row = owner) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const list = { data: [row], meta: { total: 1, totalPages: 1 } };
  client.setQueryData([...queryKeys.users.all, 'list', { page: 1, perPage: 20 }], list);
  const user = userEvent.setup();
  const get = vi.spyOn(api, 'get').mockImplementation(async (_path, options) => {
    if (options?.query?.role === 'owner') {
      if (active === -1) throw new Error('Count unavailable');
      return { data: [owner], meta: { total: active, totalPages: 1 } };
    }
    return list;
  });
  const post = vi.spyOn(api, 'post').mockResolvedValue(target);
  const patch = vi.spyOn(api, 'patch').mockResolvedValue(target);
  const router = createMemoryRouter(
    [
      { path: '/admin/users', element: <UsersPage /> },
      { path: '/account', element: <p>Personal settings</p> },
      { path: '/servers', element: <p>Servers</p> },
    ],
    { initialEntries: ['/servers', '/admin/users'] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  async function menu(name: string) {
    const trigger = (await screen.findAllByRole('button', { name: 'Actions for ' + name }))[0]!;
    await user.click(trigger);
    return within(await screen.findByRole('menu'));
  }
  async function edit(name: string) {
    const actions = await menu(name);
    await user.click(actions.getByRole('menuitem', { name: 'Edit account' }));
    return activeDialog('dialog');
  }
  return { client, user, get, patch, post, router, menu, edit };
}
function expectPrivate(client: ReturnType<typeof createQueryClient>) {
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
    ),
  ).not.toContain(placeholder);
}
function set(field: HTMLElement, value: string) {
  fireEvent.change(field, { target: { value } });
}
afterEach(() => {
  vi.restoreAllMocks();
  auth.user.role = 'owner';
});
describe('User administration', () => {
  it('counts only active owners globally and links self-service password changes to Account', async () => {
    const { get, user, edit } = setup();
    const form = await edit('First');
    expect(get).toHaveBeenCalledWith('/users', {
      query: { role: 'owner', suspended: false, perPage: 1 },
    });
    expect(form.queryByLabelText('New password')).toBeNull();
    expect(form.getByRole('combobox')).toBeDisabled();
    expect(form.getByText(/one active owner/)).toBeVisible();
    await user.click(form.getByRole('link', { name: 'Account' }));
    expect(await screen.findByText('Personal settings')).toBeVisible();
  });
  it.each([
    [2, false],
    [-1, true],
  ] as const)(
    'protects an owner when the active count is unavailable (%i)',
    async (active, locked) => {
      const { edit } = setup(active);
      const roles = (await edit('First')).getByRole('combobox');
      if (locked) expect(roles).toBeDisabled();
      else expect(roles).toBeEnabled();
    },
  );
  it('allows reactivation and editing of a suspended owner', async () => {
    const { menu, user } = setup(1, former);
    const actions = await menu('Other');
    expect(actions.getByRole('menuitem', { name: 'Reactivate' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(actions.getByRole('menuitem', { name: 'Edit account' }));
    const form = await activeDialog('dialog');
    expect(form.getByRole('combobox')).toBeEnabled();
  });
  it('does not offer an administrator the ability to reset an owner password', async () => {
    auth.user.role = 'admin';
    const { menu } = setup(1, former);
    expect((await menu('Other')).getByRole('menuitem', { name: 'Edit account' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
  it.each([true, false])(
    'keeps credentials out of caches across initial failure and retry (create %s)',
    async (create) => {
      const { user, edit, post, patch, client, router } = setup(1, target);
      if (create) await user.click(screen.getByRole('button', { name: 'New user' }));
      const form = create ? await activeDialog('dialog') : await edit('Sample');
      if (create) {
        set(form.getByLabelText('Display name'), 'Example');
        set(form.getByLabelText('Email'), 'new@example.test');
        set(form.getByLabelText('Username'), 'example');
      } else expect(form.getByText(/removes all their API keys/)).toBeVisible();
      const field = form.getByLabelText(create ? 'Password' : 'New password');
      set(field, placeholder);
      const submit = form.getByRole('button', { name: create ? 'Create user' : 'Save changes' });
      const send = create ? post : patch;
      let fail!: (error: Error) => void;
      send.mockReturnValueOnce(
        new Promise((_, reject) => {
          fail = reject;
        }),
      );
      await user.click(submit);
      fireEvent.submit(field.closest('form')!);
      expect(send).toHaveBeenCalledTimes(1);
      expectPrivate(client);
      expect(form.getByRole('button', { name: 'Cancel' })).toBeDisabled();
      expect(field).toHaveAttribute('readonly');
      await user.keyboard('{Escape}');
      await act(async () => {
        await router.navigate(-1);
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(field).toBeVisible();
      fail(new ApiError({ code: 'already_exists', status: 409, message: 'Email already taken.' }));
      await waitFor(() => expect(form.getByRole('alert')).toHaveFocus());
      expect(field).toHaveValue(placeholder);
      expectPrivate(client);
      await user.click(submit);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(send).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(queryKeys.users.detail(target.id))).toEqual(target);
      expectPrivate(client);
    },
  );
  it('keeps unsaved edits on Back and permits a deliberate discard', async () => {
    const { user, edit, router, patch } = setup(1, target);
    const form = await edit('Sample');
    const field = form.getByLabelText('New password');
    set(field, placeholder);
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    await act(async () => {
      await router.navigate(-1);
    });
    const prompt = await activeDialog('alertdialog');
    await user.click(prompt.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(field).toHaveValue(placeholder);
    await act(async () => {
      await router.navigate(-1);
    });
    await user.click(
      (await activeDialog('alertdialog')).getByRole('button', {
        name: 'Discard changes',
      }),
    );
    expect(await screen.findByText('Servers')).toBeVisible();
    expect(patch).not.toHaveBeenCalled();
  });
  it('warns about suspension and prevents duplicate action while waiting', async () => {
    const { user, menu, patch } = setup(1, target);
    await user.click((await menu('Sample')).getByRole('menuitem', { name: 'Suspend' }));
    const prompt = await activeDialog('alertdialog');
    expect(prompt.getByRole('region', { name: 'Account access details' })).toHaveAttribute(
      'tabindex',
      '0',
    );
    expect(prompt.getByText(/blocks their API keys/)).toBeVisible();
    expect(prompt.getByText(/tries to stop/)).toBeVisible();
    let done!: (v: User) => void;
    patch.mockReturnValueOnce(
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    const action = prompt.getByRole('button', { name: 'Suspend account' });
    fireEvent.click(action);
    fireEvent.click(action);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(prompt.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    done(target);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});
