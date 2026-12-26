import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchAuthenticatedBlob } from '../../hooks/use-files.js';
import { api } from '../api-client.js';
import { AuthProvider, useAuth } from '../auth.js';
import { createQueryClient } from '../query.js';
import { markSession, sessionMarker } from '../browser-session.js';

const reply = (name = 'Ada', accessToken = 'only-in-memory') =>
  Response.json({
    user: { id: name, displayName: name, role: 'member' },
    accessToken,
    expiresIn: 900,
  });
const expired = () =>
  Response.json({ error: { code: 'token_expired', message: 'Expired' } }, { status: 401 });
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  api.setAccessToken(null);
  localStorage.clear();
  api.checkSession();
});
const mock = () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
const signIn = async () => {
  mock().mockResolvedValueOnce(reply());
  await api.signIn('/auth/login', {});
};

it('coalesces bootstrap, REST and console refresh and reuses the renewed token on late 401s', async () => {
  await signIn();
  const late = gate<Response>(),
    renew = gate<Response>();
  const request = mock()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(expired())
    .mockReturnValueOnce(renew.promise)
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const slow = api.get('/slow');
  const write = api.post('/command', { value: 1 });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  const consoleRefresh = api.ensureFreshToken();
  const bootstrap = api.refreshSession();
  renew.resolve(reply('Ada', 'new'));
  await expect(write).resolves.toEqual({ ok: true });
  expect(await consoleRefresh).toBe('new');
  expect((await bootstrap).user.id).toBe('Ada');
  late.resolve(expired());
  await expect(slow).resolves.toEqual({ ok: true });
  expect(request.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
    'slow',
    'command',
    'refresh',
    'command',
    'slow',
  ]);
  for (const [, options] of request.mock.calls.slice(3)) {
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer new');
  }
  expect(JSON.stringify(localStorage)).not.toMatch(/only-in-memory|Ada/);
});

it.each([
  '/auth/login',
  '/auth/register',
  '/auth/password',
  '/auth/keys',
  '/auth/totp/setup',
  '/auth/logout',
])('never retries a rejected account mutation %s', async (path) => {
  await signIn();
  const request = mock().mockResolvedValueOnce(
    Response.json(
      { error: { code: 'invalid_credentials', message: 'Wrong password' } },
      { status: 401 },
    ),
  );
  await expect(api.post(path)).rejects.toMatchObject({ status: 401 });
  expect(request).toHaveBeenCalledOnce();
});

it('never replays a write under a different account even if marker events were unavailable', async () => {
  await signIn();
  const request = mock()
    .mockResolvedValueOnce(expired())
    .mockResolvedValueOnce(reply('Bea', 'another'));
  await expect(api.post('/command')).rejects.toMatchObject({ status: 401 });
  expect(request).toHaveBeenCalledTimes(2);
  expect(api.accessToken).toBeNull();
});

it('drops old successes and late failures after a new login, even for a fetch ignoring cancellation', async () => {
  await signIn();
  const old = gate<Response>(),
    late = gate<Response>();
  const request = mock()
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(reply('Bea', 'next'));
  const calls = [api.get('/first'), api.get('/second')];
  const finished = Promise.allSettled(calls);
  await api.signIn('/auth/login', {});
  old.resolve(Response.json({ stale: true }));
  late.resolve(expired());
  expect(await finished).toMatchObject([
    { status: 'rejected', reason: { name: 'AbortError' } },
    { status: 'rejected', reason: { name: 'AbortError' } },
  ]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(api.accessToken).toBe('next');
});

it('does not restore a stale session after an offline logout or a late refresh', async () => {
  await signIn();
  const renew = gate<Response>();
  const request = mock()
    .mockReturnValueOnce(renew.promise)
    .mockRejectedValueOnce(new TypeError('Offline'));
  const renewal = api.ensureFreshToken();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  const logout = api.signOut();
  expect(api.accessToken).toBeNull();
  renew.resolve(reply('Ada', 'late'));
  await logout;
  expect(await renewal).toBeNull();
  await expect(api.refreshSession()).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[0]).toMatch(/auth\/logout$/);
  expect(api.accessToken).toBeNull();
});

it('keeps transient refresh failures distinct from forced sign-out without replaying the command', async () => {
  await signIn();
  const request = mock()
    .mockResolvedValueOnce(expired())
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(reply('Ada', 'fresh'));
  await expect(api.post('/command')).rejects.toMatchObject({ status: 503 });
  expect(api.accessToken).toBe('only-in-memory');
  expect(await api.ensureFreshToken()).toBe('fresh');
  expect(request.mock.calls.filter(([url]) => String(url).endsWith('/command'))).toHaveLength(1);
});

it('clears a changed login on pageshow and isolates the next cache from late rollbacks', async () => {
  const request = mock()
    .mockResolvedValueOnce(reply())
    .mockResolvedValueOnce(reply('Bea', 'fresh'));
  const root = createQueryClient();
  const { result } = renderHook(() => ({ auth: useAuth(), client: useQueryClient() }), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={root}>
        <AuthProvider>{children}</AuthProvider>
      </QueryClientProvider>
    ),
  });
  await waitFor(() => expect(result.current.auth.user?.id).toBe('Ada'));
  const old = result.current.client;
  old.setQueryData(['private'], 'old result');
  act(() => {
    markSession('in');
    window.dispatchEvent(new Event('pageshow'));
  });
  expect(api.accessToken).toBeNull();
  expect(result.current.auth.status).toBe('anonymous');
  expect(old.getQueryData(['private'])).toBeUndefined();
  await act(async () => {
    await result.current.auth.login({ email: 'bea@example.invalid', password: 'dummy' });
  });
  expect(result.current.auth.user?.id).toBe('Bea');
  old.setQueryData(['private'], 'late optimistic rollback');
  expect(result.current.client.getQueryData(['private'])).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(['/auth/password', '/auth/me', '/auth/keys'])(
  'renews after expiry on %s without resubmitting',
  async (path) => {
    await signIn();
    const request = mock()
      .mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(reply('Ada', 'new'));
    await expect(api.post(path)).rejects.toMatchObject({
      message: 'Session renewed. Review your changes and submit again.',
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0]).toMatch(/auth\/refresh$/);
    expect(api.accessToken).toBe('new');
  },
);

it('never resolves the audit export after the account changed during the body read', async () => {
  await signIn();
  const blob = gate<Blob>();
  const response = new Response('synthetic');
  const read = vi.spyOn(response, 'blob').mockReturnValue(blob.promise);
  const request = mock().mockResolvedValueOnce(response);
  const exported = fetchAuthenticatedBlob('/audit/export', undefined, 'audit.csv');
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  markSession('out');
  api.checkSession();
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  blob.resolve(new Blob(['synthetic']));
  await expect(exported).rejects.toMatchObject({ name: 'AbortError' });
});

it('does not renew an old session on a failed login', async () => {
  await signIn();
  const request = mock().mockResolvedValueOnce(expired());
  await expect(api.signIn('/auth/login', {})).rejects.toMatchObject({ status: 401 });
  expect(request).toHaveBeenCalledOnce();
});

it('honors a sign-out during initial restoration before any access token exists', async () => {
  const loading = gate<Response>();
  const request = mock()
    .mockReturnValueOnce(loading.promise)
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const restore = api.refreshSession();
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  await api.signOut();
  loading.resolve(reply());
  await expect(restore).rejects.toMatchObject({ name: 'AbortError' });
  expect(api.accessToken).toBeNull();
});

it.each([401, 403])(
  'announces definitive %i refresh rejection to the other tabs',
  async (status) => {
    await signIn();
    mock().mockResolvedValueOnce(new Response('', { status }));
    await expect(api.ensureFreshToken()).resolves.toBeNull();
    expect(api.accessToken).toBeNull();
    expect(sessionMarker()).toMatch(/^expired\./);
  },
);

it('leaves a newer login intact on late refresh rejection', async () => {
  await signIn();
  const pending = gate<Response>();
  const request = mock().mockReturnValueOnce(pending.promise);
  const refresh = api.ensureFreshToken();
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  const newer = markSession('in');
  pending.resolve(expired());
  expect(await refresh).toBeNull();
  expect(sessionMarker()).toBe(newer);
  expect(api.accessToken).toBeNull();
});

it('reports an unavailable cookie lock without spending the cookie', async () => {
  const request = mock();
  vi.stubGlobal('navigator', { locks: { request: vi.fn().mockRejectedValue(new Error('Busy')) } });
  await expect(api.refreshSession()).rejects.toThrow(/close other Platter tabs/);
  expect(request).not.toHaveBeenCalled();
});

it('uses the one-time recovery endpoint without sending or retrying another credential', async () => {
  const request = mock()
    .mockResolvedValueOnce(reply())
    .mockResolvedValueOnce(expired())
    .mockResolvedValueOnce(reply('Bea', 'recovered'));
  const { result } = renderHook(() => useAuth(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={createQueryClient()}>
        <AuthProvider>{children}</AuthProvider>
      </QueryClientProvider>
    ),
  });
  await waitFor(() => expect(result.current.status).toBe('authenticated'));
  const values = { email: 'bea@example.invalid', password: 'fixture', recoveryCode: 'code-one' };
  const submit = () => result.current.login({ ...values, totp: '123456', rememberMe: true });
  await expect(submit()).rejects.toMatchObject({ status: 401 });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[0]).toMatch(/auth\/totp\/recover$/);
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual(values);
  await act(async () => {
    await result.current.login({ ...values, recoveryCode: 'code-two' });
  });
  expect(request).toHaveBeenCalledTimes(3);
  expect(result.current.user?.id).toBe('Bea');
  expect(api.accessToken).toBe('recovered');
  expect(JSON.stringify(localStorage)).not.toMatch(/code-one|code-two|recovered/);
});
