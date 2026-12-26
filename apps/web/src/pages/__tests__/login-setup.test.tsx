import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { api, ApiError, NetworkError } from '@/lib/api-client.js';
import { createQueryClient } from '@/lib/query.js';
import { LoginPage } from '@/pages/LoginPage';
import { SetupPage } from '@/pages/SetupPage';

const auth = vi.hoisted(() => ({
  status: 'anonymous',
  login: vi.fn(),
  register: vi.fn(),
  user: { role: 'member' },
}));
vi.mock('@/lib/auth.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => auth,
}));

const next = '?next=' + encodeURIComponent('/servers/srv_one/files?path=mods');
const password = 'sample words for testing';
const email = 'test@example.test';
const challenge = new ApiError({
  status: 401,
  code: 'invalid_credentials',
  message: 'Sign in failed',
  details: { totp: ['A six-digit code is required.'] },
});

function renderForm(needsSetup = false, offline = false) {
  const user = userEvent.setup();
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const info = vi.spyOn(api, 'get').mockResolvedValue({ needsSetup });
  if (offline) info.mockRejectedValueOnce(new NetworkError());
  const router = createMemoryRouter(
    [
      { path: '/login', element: <LoginPage /> },
      { path: '/setup', element: <SetupPage /> },
    ],
    { initialEntries: ['/login' + next] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { info, router, user };
}
function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
async function ready(setup = false) {
  const context = renderForm(setup);
  if (setup) {
    await screen.findByLabelText('Your name');
    fill('Your name', 'First Operator');
  } else await screen.findByLabelText('Email');
  fill('Email', email);
  fill('Password', password);
  return context;
}
async function secondStep() {
  const { user } = await ready();
  expect(screen.queryByText('Use a recovery code')).toBeNull();
  auth.login.mockRejectedValueOnce(challenge);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  const code = await screen.findByLabelText('Authentication code');
  expect(code).toHaveFocus();
  expect(auth.login).toHaveBeenCalledWith({ email, password });
  return user;
}
afterEach(() => {
  auth.status = 'anonymous';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  auth.login.mockReset();
  auth.register.mockReset();
});

describe('Sign in', () => {
  it('accepts grouped six-digit codes and keeps leading zeroes', async () => {
    const user = await secondStep();
    await user.paste('012 345');
    await user.keyboard('{Enter}');
    expect(auth.login).toHaveBeenLastCalledWith({ email, password, totp: '012345' });
  });
  it('keeps invalid codes local and restores focus', async () => {
    const user = await secondStep();
    await user.type(screen.getByLabelText('Authentication code'), '123');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/six digits/i);
    expect(screen.getByLabelText('Authentication code')).toHaveFocus();
    expect(auth.login).toHaveBeenCalledTimes(1);
  });
  it('submits only one factor and makes an unused recovery code easy to retry', async () => {
    const user = await secondStep();
    fill('Authentication code', '012345');
    await user.click(screen.getByRole('button', { name: 'Use a recovery code' }));
    const field = screen.getByLabelText('Recovery code');
    expect(field).toHaveFocus();
    expect(field).toHaveValue('');
    auth.login.mockRejectedValueOnce(
      new ApiError({ status: 401, code: 'invalid_credentials', message: 'Bad code' }),
    );
    await user.paste('  DEMOX-CODES  ');
    await user.keyboard('{Enter}');
    expect(auth.login).toHaveBeenLastCalledWith({ email, password, recoveryCode: 'DEMOX-CODES' });
    expect(field).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent(/code/i);
    await user.click(screen.getByRole('button', { name: 'Use an authenticator code' }));
    expect(screen.getByLabelText('Authentication code')).toHaveFocus();
    expect(screen.getByLabelText('Authentication code')).toHaveValue('');
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it.each(['Email', 'Password'])(
    'forgets the previous challenge after changing %s',
    async (label) => {
      const user = await secondStep();
      await user.click(screen.getByText('Use a recovery code'));
      fill('Recovery code', 'DEMOX-CODES');
      fill(label, label === 'Email' ? 'another@example.test' : 'other passphrase');
      expect(screen.queryByLabelText('Recovery code')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Sign in' }));
      expect(auth.login).toHaveBeenLastCalledWith({
        email: label === 'Email' ? 'another@example.test' : email,
        password: label === 'Password' ? 'other passphrase' : password,
      });
    },
  );
  it('does not distinguish a rejected password from an unknown email', async () => {
    const { user } = await ready();
    auth.login.mockRejectedValueOnce(
      new ApiError({ status: 401, code: 'invalid_credentials', message: 'Unknown account' }),
    );
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The email and password do not match an account.',
    );
    expect(screen.queryByText('Unknown account')).toBeNull();
  });
  it('explains HTTP on a private network and recovers a lost installation check', async () => {
    vi.stubGlobal('isSecureContext', false);
    const { info, user, router } = renderForm(true, true);
    expect(await screen.findByText(/HTTP sends your password/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Your name')).toBeVisible();
    expect(info).toHaveBeenCalledTimes(2);
    expect(router.state.location.search).toBe(next);
    expect(auth.login).not.toHaveBeenCalled();
  });
});

describe('First owner', () => {
  it('does not promise ownership to a member who reaches setup after another account was created', async () => {
    auth.status = 'authenticated';
    const router = createMemoryRouter([{ path: '/setup', element: <SetupPage /> }], {
      initialEntries: ['/setup' + next],
    });
    vi.spyOn(api, 'get').mockResolvedValue({ needsSetup: false });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/signed in as a member/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/login' + next);
    expect(screen.queryByLabelText('Your name')).toBeNull();
  });
  it('keeps generated names within server limits and respects a manual choice', async () => {
    const { router } = await ready(true);
    expect(router.state.location.search).toBe(next);
    fill('Your name', 'A'.repeat(48));
    expect(screen.getByLabelText('Username')).toHaveValue('a'.repeat(32));
    fill('Username', 'My_User');
    fill('Your name', 'New Name');
    expect(screen.getByLabelText('Username')).toHaveValue('my_user');
  });
  it.each([
    ['password1234', 'Too common.'],
    ['long words '.repeat(26), 'Too long.'],
  ])('does not endorse a rejected password %#', async (value, reason) => {
    const { user } = await ready(true);
    fill('Password', value);
    expect(screen.getByText(reason)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Create account and sign in' }));
    expect(auth.register).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveFocus();
  });
  it.each([
    [403, 'forbidden', 'Another session'],
    [409, 'already_exists', 'already taken'],
  ] as const)(
    'checks the installation again before switching to sign in after %i',
    async (status, code, notice) => {
      const { user, info, router } = await ready(true);
      info.mockResolvedValueOnce({ needsSetup: false });
      auth.register.mockRejectedValueOnce(new ApiError({ status, code, message: 'Conflict' }));
      await user.click(screen.getByRole('button', { name: 'Create account and sign in' }));
      await screen.findByRole('heading', { name: 'Sign in' });
      expect(screen.getByRole('alert')).toHaveTextContent(notice);
      expect(screen.getByRole('alert')).toHaveFocus();
      expect(router.state.location.search).toBe(next);
      expect(info).toHaveBeenCalledTimes(2);
      expect(screen.getByLabelText('Password')).toHaveValue('');
      expect(auth.login).not.toHaveBeenCalled();
    },
  );
  it('stays on setup when uniqueness fails but registration is still required', async () => {
    const { user, info } = await ready(true);
    auth.register.mockRejectedValueOnce(
      new ApiError({
        status: 409,
        code: 'already_exists',
        message: 'That username is already taken.',
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Create account and sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/username/);
    expect(info).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Your name')).toHaveValue('First Operator');
  });
});

it.each([true, false])(
  'guards pending submits and keeps input on connection failure (setup %s)',
  async (setup) => {
    const { user } = await ready(setup);
    const send = setup ? auth.register : auth.login;
    let fail!: (error: Error) => void;
    send.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    const button = screen.getByRole('button', {
      name: setup ? 'Create account and sign in' : 'Sign in',
    });
    await user.click(button);
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByLabelText('Password')).toHaveAttribute('readonly');
    await user.keyboard('{Enter}{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
    fail(new NetworkError());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveFocus());
    expect(screen.getByLabelText('Password')).toHaveValue(password);
    await user.click(button);
    expect(send).toHaveBeenCalledTimes(2);
  },
);
