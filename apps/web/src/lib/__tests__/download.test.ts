import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { api } from '../api-client.js';
import { startDownload } from '../download.js';

const path = '/servers/srv_test/files/download-grant';
const body = { path: 'world/level.dat' };
const proof = { id: 'a'.repeat(32), token: 'b'.repeat(64) };
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.useFakeTimers();
  api.setAccessToken('fixture-jwt');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  api.setAccessToken(null);
});

it('refreshes through the ordinary API and submits only the one-use proof to a same-origin POST', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(json({ error: { code: 'token_expired', message: 'Expired' } }, 401))
    .mockResolvedValueOnce(json({ accessToken: 'renewed', user: { id: 'usr_a' } }))
    .mockResolvedValueOnce(json(proof))
    .mockResolvedValueOnce(json({ state: 'pending' }))
    .mockResolvedValueOnce(json({ state: 'accepted', sizeBytes: 20_000_000_000 }));
  vi.stubGlobal('fetch', fetch);
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    expect(this.isConnected).toBe(true);
    expect(this.method).toBe('post');
    expect(this.target).toBe('_self');
    expect(this.action).toBe(location.origin + API_PREFIX + '/downloads/consume');
    expect(Object.fromEntries(new FormData(this))).toEqual(proof);
  });
  const handoff = startDownload(path, body);
  await expect(startDownload(path, body)).rejects.toThrow(/previous download/);
  await vi.advanceTimersByTimeAsync(800);
  await handoff;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(document.querySelector('form')).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(
    [path, '/auth/refresh', path, '/downloads/status', '/downloads/status'].map(
      (route) => API_PREFIX + route,
    ),
  );
  const options = fetch.mock.calls[3]![1] as RequestInit;
  expect(options.body).toBe(JSON.stringify({ id: proof.id }));
  expect(new Headers(options.headers).get('authorization')).toBe('Bearer renewed');
  expect(vi.getTimerCount()).toBe(0);
});

it('surfaces an opening failure and never reports completion', async () => {
  vi.spyOn(api, 'post').mockResolvedValueOnce(proof).mockResolvedValueOnce({ state: 'failed' });
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const handoff = expect(startDownload(path, body)).rejects.toThrow(/could not start/);
  await vi.advanceTimersByTimeAsync(250);
  await handoff;
});

it('does not submit a delayed grant after logout', async () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  vi.spyOn(api, 'post').mockResolvedValueOnce(proof);
  const handoff = startDownload(path, body);
  api.setAccessToken(null);
  await expect(handoff).rejects.toThrow(/Sign in/);
  expect(submit).not.toHaveBeenCalled();
});

it('rejects a malformed grant without submitting a form', async () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  vi.spyOn(api, 'post').mockResolvedValueOnce({ ...proof, token: 'bad' });
  await expect(startDownload(path, body)).rejects.toThrow(/could not be prepared/);
  expect(submit).not.toHaveBeenCalled();
});
