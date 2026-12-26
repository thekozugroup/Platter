import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SessionUser } from '@platter/shared';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { api, ApiError, NetworkError } from '@/lib/api-client.js';
import { createQueryClient } from '@/lib/query.js';
import { TwoFactorCard } from '@/pages/account/ProfilePage';

const mocks = vi.hoisted(() => ({ setUser: vi.fn(), copy: vi.fn() }));
vi.mock('@/lib/auth.js', () => ({ useAuth: () => ({ setUser: mocks.setUser }) }));
vi.mock('@/lib/utils', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  copyToClipboard: mocks.copy,
}));
vi.mock('@/components/ui/toast', () => ({ toast: { create: vi.fn() } }));

const member: SessionUser = {
  id: 'demo',
  email: 'test@example.test',
  username: 'tester',
  displayName: 'Test',
  avatarColor: '#000000',
  role: 'member',
  totpEnabled: false,
  createdAt: '2026-12-20T00:00:00Z',
  lastLoginAt: null,
};
const setup = {
  secret: 'example-fixture',
  otpauthUrl: 'example.invalid/fixture',
  recoveryCodes: ['first-example', 'second-example'],
};
const button = (name: string) => screen.getByRole('button', { name });
function start(on = false) {
  const user = userEvent.setup();
  const client = createQueryClient();
  const post = vi.spyOn(api, 'post').mockResolvedValue(setup);
  const remove = vi.spyOn(api, 'delete').mockResolvedValue({ ok: true });
  const card = (account: SessionUser) => (
    <QueryClientProvider client={client}>
      <TwoFactorCard user={account} />
      <button type="button">Other settings</button>
    </QueryClientProvider>
  );
  const { rerender } = render(card({ ...member, totpEnabled: on }));
  return { post, remove, user, client, update: (account: SessionUser) => rerender(card(account)) };
}
async function edit(on = false) {
  const context = start(on);
  await context.user.click(button(on ? 'Turn it off' : 'Set it up'));
  const field = await screen.findByLabelText(on ? 'Current code' : 'Code from your app');
  return { ...context, field, action: button(on ? 'Turn off two-factor' : 'Turn on two-factor') };
}
afterEach(() => {
  vi.restoreAllMocks();
  mocks.setUser.mockReset();
  mocks.copy.mockReset();
});
describe('Two-factor settings', () => {
  it('does not pull focus back from another settings card when a slow response arrives', async () => {
    const { post, user } = start();
    let resolve!: (value: typeof setup) => void;
    post.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await user.click(button('Set it up'));
    await user.click(button('Other settings'));
    resolve(setup);
    expect(await screen.findByLabelText('Setup key')).toBeVisible();
    expect(button('Other settings')).toHaveFocus();
  });
  it('guards repeated setup and drops the key, codes and QR on cancel', async () => {
    const { post, user, client } = start();
    let resolve!: (value: typeof setup) => void;
    post.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await user.click(button('Set it up'));
    await user.keyboard('{Enter}{Enter}');
    expect(post).toHaveBeenCalledTimes(1);
    resolve(setup);
    expect(await screen.findByText('Connect your authenticator')).toHaveFocus();
    expect(screen.getByLabelText('All recovery codes')).toHaveValue(setup.recoveryCodes.join('\n'));
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    await user.click(button('Cancel'));
    expect(button('Set it up')).toHaveFocus();
    expect(screen.queryByLabelText('Setup key')).toBeNull();
    expect(screen.queryByLabelText('All recovery codes')).toBeNull();
    expect(document.querySelector('[data-slot=qr-code]')).toBeNull();
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });
  it.each(['Setup key', 'All recovery codes'])(
    'copies the whole %s and requires a deliberate action to select on clipboard denial',
    async (label) => {
      const { user } = await edit();
      mocks.copy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const value = label === 'Setup key' ? setup.secret : setup.recoveryCodes.join('\n');
      const field = screen.getByLabelText<HTMLTextAreaElement>(label);
      expect(field).toHaveAttribute('readonly');
      const copy = button('Copy ' + label.toLowerCase());
      await user.click(copy);
      expect(mocks.copy).toHaveBeenCalledWith(value);
      expect(await screen.findByText(label + ' copied.')).toBeVisible();
      await user.click(copy);
      expect(await screen.findByText(/Clipboard unavailable/)).toBeVisible();
      expect(copy).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(field).toHaveFocus();
      expect(field.selectionEnd - field.selectionStart).toBe(value.length);
      expect(document.querySelector('[role=status] textarea,[role=alert] textarea')).toBeNull();
      for (const region of screen.getAllByRole('status')) {
        expect(region).not.toHaveTextContent(setup.secret);
        expect(region).not.toHaveTextContent(setup.recoveryCodes[0]!);
      }
    },
  );
  it('keeps setup private when the account changes', async () => {
    const { update } = await edit();
    update({ ...member, id: 'other' });
    expect(screen.queryByLabelText('Setup key')).toBeNull();
    expect(screen.queryByLabelText('All recovery codes')).toBeNull();
    expect(button('Set it up')).toBeEnabled();
  });
  it('keeps setup available after a lost connection without creating a second request', async () => {
    const { post, user } = start();
    post.mockRejectedValueOnce(new NetworkError());
    await user.click(button('Set it up'));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(button('Set it up')).toHaveFocus();
    expect(post).toHaveBeenCalledTimes(1);
    await user.keyboard('{Enter}');
    expect(await screen.findByLabelText('Setup key')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it.each([true, false])(
    'requires a complete code and serializes changes (enabled %s)',
    async (on) => {
      const { post, remove, user, field, action, update, client } = await edit(on);
      post.mockClear();
      let resolve!: (v: unknown) => void;
      const send = on ? remove : post;
      send.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      field.focus();
      await user.paste('012 3456');
      expect(action).toBeDisabled();
      fireEvent.submit(field.closest('form')!);
      expect(send).not.toHaveBeenCalled();
      await user.clear(field);
      await user.paste('012 345');
      await user.keyboard('{Enter}{Enter}{Enter}');
      expect(send).toHaveBeenCalledTimes(1);
      if (on) expect(remove).toHaveBeenCalledWith('/auth/totp', { body: { token: '012345' } });
      else expect(post).toHaveBeenCalledWith('/auth/totp/confirm', { token: '012345' });
      expect(button('Cancel')).toBeDisabled();
      expect(field).toHaveAttribute('readonly');
      expect(client.getMutationCache().getAll()).toHaveLength(0);
      const updated = { ...member, totpEnabled: on, displayName: 'Edited elsewhere' };
      update(updated);
      resolve({ ok: true });
      await waitFor(() =>
        expect(mocks.setUser).toHaveBeenCalledWith({ ...updated, totpEnabled: !on }),
      );
      update({ ...updated, totpEnabled: !on });
      expect(button(on ? 'Set it up' : 'Turn it off')).toHaveFocus();
      expect(screen.queryByLabelText('Setup key')).toBeNull();
    },
  );
  it.each([true, false])(
    'guides a rejected code retry and clears the warning on cancel (enabled %s)',
    async (on) => {
      const { post, remove, user, field, action } = await edit(on);
      const send = on ? remove : post;
      send.mockRejectedValueOnce(
        new ApiError({
          code: 'invalid_credentials',
          status: 401,
          message: 'That code is not valid.',
          details: { token: ['Check your authenticator app.'] },
        }),
      );
      await user.type(field, '012-345');
      await user.click(action);
      expect(await screen.findByRole('alert')).toHaveTextContent(/new code/i);
      expect(field).toHaveFocus();
      expect(field).toHaveValue('');
      expect(action).toBeDisabled();
      expect(mocks.setUser).not.toHaveBeenCalled();
      await user.click(button('Cancel'));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(button(on ? 'Turn it off' : 'Set it up')).toHaveFocus();
    },
  );
});
