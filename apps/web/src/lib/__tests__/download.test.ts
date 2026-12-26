import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { api, NetworkError } from '../api-client.js';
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

const archivePath = '/servers/srv_test/backups/bak_test/download-grant';

it('waits past the proof lifetime only while the archive is being checked', async () => {
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const onCheck = vi.fn();
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce(proof)
    .mockResolvedValue({ state: 'checking', checkedBytes: 67_108_864, sizeBytes: 2_000_000_000 });
  const handoff = startDownload(archivePath, {}, { onCheck });
  await vi.advanceTimersByTimeAsync(47_000);
  expect(onCheck).toHaveBeenCalledWith(67_108_864, 2_000_000_000);
  expect(post.mock.calls.length).toBeLessThan(20);
  await expect(startDownload(path, body)).rejects.toThrow(/previous download/);
  post.mockResolvedValueOnce({ state: 'accepted', sizeBytes: 2_000_000_000 });
  await vi.advanceTimersByTimeAsync(5_000);
  await handoff;
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels an opening checksum check by receipt, releasing the tab for the next download', async () => {
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce(proof)
    .mockResolvedValueOnce({ state: 'checking', checkedBytes: 0, sizeBytes: null })
    .mockResolvedValueOnce({ state: 'cancelled' });
  const controller = new AbortController();
  const onCheck = vi.fn();
  const cancelled = expect(
    startDownload(archivePath, {}, { signal: controller.signal, onCheck }),
  ).rejects.toHaveProperty('name', 'AbortError');
  await vi.advanceTimersByTimeAsync(250);
  expect(onCheck).toHaveBeenCalledWith(0, null);
  controller.abort();
  await cancelled;
  expect(post.mock.calls.at(-1)?.slice(0, 2)).toEqual([
    '/downloads/status',
    { id: proof.id, cancel: true },
  ]);
  expect(vi.getTimerCount()).toBe(0);
  post.mockResolvedValueOnce(proof).mockResolvedValueOnce({ state: 'accepted', sizeBytes: 40 });
  const next = startDownload(path, body);
  await vi.advanceTimersByTimeAsync(250);
  await next;
});

it('never submits a cancelled grant or sends a second credential', async () => {
  const controller = new AbortController();
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const post = vi.spyOn(api, 'post').mockResolvedValueOnce(proof);
  const pending = startDownload(archivePath, {}, { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toHaveProperty('name', 'AbortError');
  expect(submit).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('expires an unconsumed form without treating pending status as preflight', async () => {
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce(proof)
    .mockResolvedValue({ state: 'pending' });
  const expired = expect(startDownload(archivePath, {})).rejects.toThrow(/Could not confirm/);
  await vi.advanceTimersByTimeAsync(35_001);
  await expired;
  expect(post.mock.calls.at(-1)?.[1]).toEqual({ id: proof.id, cancel: true });
});

it('retries a dropped status lookup without submitting a second download', async () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce(proof)
    .mockResolvedValueOnce({ state: 'checking', checkedBytes: 10, sizeBytes: 100 })
    .mockRejectedValueOnce(new NetworkError())
    .mockResolvedValueOnce({ state: 'accepted', sizeBytes: 100 });
  const result = startDownload(archivePath, {});
  await vi.advanceTimersByTimeAsync(1500);
  await result;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(post.mock.calls.map(([url]) => url)).toEqual([
    archivePath,
    ...Array<string>(3).fill('/downloads/status'),
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it('requests cancellation after two lost status checks and advises looking in the browser', async () => {
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce(proof)
    .mockRejectedValueOnce(new NetworkError())
    .mockRejectedValueOnce(new NetworkError())
    .mockResolvedValueOnce({ state: 'cancelled' });
  const result = expect(startDownload(archivePath, {})).rejects.toThrow(/Check your browser/);
  await vi.advanceTimersByTimeAsync(800);
  await result;
  expect(post).toHaveBeenCalledTimes(4);
  expect(post.mock.calls.at(-1)?.[1]).toEqual({ id: proof.id, cancel: true });
});
