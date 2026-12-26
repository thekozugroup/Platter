import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModpackUpdateSummary, ServerSummary } from '@platter/shared';
import { api, ApiError } from '@/lib/api-client';
import { PackChecks } from '../pack-checks';

function server(
  id: string,
  modpackSource: ServerSummary['modpackSource'] = 'modrinth',
): ServerSummary {
  return {
    id,
    name: id,
    modpackSource,
    blueprintKey: 'minecraft-java',
    nodeId: 'node_1',
    status: 'running',
    primaryAddress: null,
    memoryMb: 4096,
    cpuCores: 2,
    playersOnline: null,
    playersMax: null,
    updatedAt: '2026-09-01T12:00:00Z',
  };
}

const release: ModpackUpdateSummary = {
  project: { id: 'Pack0001', title: 'Valley pack' },
  current: { id: 'v0000001', versionNumber: '1.0' },
  update: { id: 'v0000002', versionNumber: '1.1' },
};

function Location() {
  const { state, pathname } = useLocation();
  return <pre data-testid="location">{JSON.stringify({ state, pathname })}</pre>;
}

function setup(servers: ServerSummary[]) {
  const user = userEvent.setup();
  const view = render(
    <>
      <PackChecks servers={servers} />
      <Location />
    </>,
    { wrapper: MemoryRouter },
  );
  return {
    user,
    unmount: view.unmount,
    change: (rows: ServerSummary[]) =>
      view.rerender(
        <>
          <PackChecks servers={rows} />
          <Location />
        </>,
      ),
  };
}

const button = () => screen.getByRole('button', { name: 'Check pack updates' });
const result = () => screen.getByRole('list', { name: 'Pack check results' });

afterEach(() => {
  vi.restoreAllMocks();
});

it('contacts only visible Modrinth servers on request and carries a precise review link', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(release);
  const other = [server('plain', null), server('curse', 'curseforge'), server('ftb', 'ftb')];
  const { user, change } = setup(other);
  expect(screen.queryByRole('region')).toBeNull();
  change([...other, server('Arcadia')]);
  expect(get).not.toHaveBeenCalled();
  button().focus();
  await user.keyboard('{Enter}');
  const link = await screen.findByRole('link', { name: 'Review update for Arcadia' });
  expect(button()).toHaveFocus();
  expect(get).toHaveBeenCalledExactlyOnceWith('/servers/Arcadia/modpack/update', {
    signal: expect.any(AbortSignal),
  });
  expect(link).toHaveAttribute('href', '/servers/Arcadia/mods');
  await user.click(link);
  expect(JSON.parse(screen.getByTestId('location').textContent!)).toEqual({
    pathname: '/servers/Arcadia/mods',
    state: {
      packUpdate: {
        serverId: 'Arcadia',
        projectId: 'Pack0001',
        expectedVersion: 'v0000001',
        versionId: 'v0000002',
      },
    },
  });
});

it('offers a plain Mods link on a singleton 409 without inventing a compatible target', async () => {
  vi.spyOn(api, 'get').mockRejectedValueOnce(
    new ApiError({ status: 409, code: 'conflict', message: 'Internal details' }),
  );
  const { user } = setup([server('srv_1')]);
  await user.click(button());
  const review = await screen.findByRole('link', { name: 'Open Mods for srv_1' });
  expect(screen.getByRole('status')).toHaveTextContent('1 of 1 checked · 1 failed');
  expect(result()).toHaveTextContent(
    /Refresh the list or check the Minecraft version and loader in Mods/,
  );
  expect(result()).not.toHaveTextContent(
    /Internal details|Review update|No newer stable|pack changed/i,
  );
  await user.click(review);
  expect(JSON.parse(screen.getByTestId('location').textContent!)).toEqual({
    pathname: '/servers/srv_1/mods',
    state: null,
  });
});

it('does not claim an unknown pin is current, isolates denied access and retains results on a poll', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockRejectedValueOnce(new ApiError({ status: 403, code: 'forbidden', message: 'Denied' }))
    .mockResolvedValueOnce({ ...release, current: null })
    .mockResolvedValueOnce({ ...release, update: null })
    .mockResolvedValueOnce(release);
  const rows = ['denied', 'unknown', 'known', 'available'].map((id) => server(id));
  const { user, change } = setup(rows);
  await user.click(button());
  await screen.findByText(/You don’t have permission/);
  expect(screen.queryByRole('link', { name: /for denied/ })).toBeNull();
  expect(screen.getAllByText(/No newer stable release/)).toHaveLength(1);
  expect(screen.getByText('Configured version unknown')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Open Mods for unknown' })).toHaveAttribute(
    'href',
    '/servers/unknown/mods',
  );
  expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('available');
  expect(screen.getByRole('status')).toHaveTextContent(
    '4 of 4 checked · 1 update · 1 unknown · 1 failed',
  );
  await user.click(screen.getByRole('button', { name: 'Hide results' }));
  expect(screen.queryByRole('list')).toBeNull();
  change(rows.map((row) => ({ ...row, playersOnline: 7 })));
  await user.click(screen.getByRole('button', { name: 'Show results' }));
  expect(result()).toBeVisible();
  expect(get).toHaveBeenCalledTimes(4);
  change(rows.map((row) => ({ ...row, updatedAt: '2026-09-02T01:00:00Z' })));
  expect(screen.queryByRole('list')).toBeNull();
  expect(get).toHaveBeenCalledTimes(4);
});

function pending() {
  const work: {
    signal: AbortSignal | null | undefined;
    finish: (value: ModpackUpdateSummary) => void;
  }[] = [];
  const get = vi.spyOn(api, 'get').mockImplementation(
    (_path, options) =>
      new Promise<ModpackUpdateSummary>((finish) => {
        work.push({ signal: options?.signal, finish });
      }),
  );
  return { work, get };
}

it('starts at most two requests, cancels queued work and ignores late responses even after restarting', async () => {
  const { get, work } = pending();
  const { user, unmount } = setup(Array.from({ length: 24 }, (_, i) => server(String(i))));
  await user.click(button());
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => {
    work[1]!.finish(release);
  });
  expect(get).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('status')).toHaveTextContent('1 of 24 checked');
  const cancel = screen.getByRole('button', { name: 'Cancel check' });
  cancel.focus();
  await user.keyboard('[Space]');
  expect(work[0]!.signal?.aborted).toBe(true);
  expect(work[2]!.signal?.aborted).toBe(true);
  expect(button()).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent(/cancelled.*1 of 24/i);
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  await user.keyboard('{Enter}');
  expect(get).toHaveBeenCalledTimes(5);
  await act(async () => {
    work[0]!.finish(release);
    work[2]!.finish(release);
  });
  expect(screen.getByRole('status')).toHaveTextContent('0 of 24 checked');
  expect(get).toHaveBeenCalledTimes(5);
  unmount();
  expect(work[3]!.signal?.aborted).toBe(true);
  expect(work[4]!.signal?.aborted).toBe(true);
});

it('aborts a replaced page and never applies a late completion or starts another request', async () => {
  const { get, work } = pending();
  const { user, change } = setup([server('one'), server('two'), server('three')]);
  await user.click(button());
  screen.getByRole('button', { name: 'Cancel check' }).focus();
  change([server('next')]);
  expect(button()).toHaveFocus();
  await waitFor(() => expect(work[0]!.signal?.aborted).toBe(true));
  await act(async () => {
    for (const task of work) task.finish(release);
  });
  expect(get).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('list')).toBeNull();
  expect(button()).toHaveAccessibleDescription(/1 server on this page/);
});

it('does not report zero updates for an entirely unknown fleet or leave stale focused links', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce({ ...release, current: null })
    .mockResolvedValueOnce(release);
  const { user, change } = setup([server('one')]);
  await user.click(button());
  await screen.findByText('Configured version unknown');
  expect(screen.getByRole('status')).not.toHaveTextContent('0 updates');
  await user.click(button());
  const link = await screen.findByRole('link', { name: 'Review update for one' });
  link.focus();
  change([{ ...server('one'), updatedAt: '2026-09-02T01:00:00Z' }]);
  expect(button()).toHaveFocus();
  expect(screen.queryByRole('list')).toBeNull();
  expect(get).toHaveBeenCalledTimes(2);
});

it('distinguishes same-named servers and builds in the review target', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({
    ...release,
    update: { id: 'newbuild', versionNumber: '1.0' },
  });
  const { user } = setup([
    { ...server('east'), name: 'Spare' },
    { ...server('west'), name: 'Spare', primaryAddress: 'west.example' },
  ]);
  await user.click(button());
  expect(
    await screen.findByRole('link', { name: 'Review update for Spare (west.example)' }),
  ).toHaveAttribute('href', '/servers/west/mods');
  expect(screen.getByRole('link', { name: 'Review update for Spare (east)' })).toHaveAttribute(
    'href',
    '/servers/east/mods',
  );
  expect(screen.getAllByText('1.0 (newbuild)')).toHaveLength(2);
});

function grouped(i: number, modpackGroup = 0) {
  return { ...server('srv_' + i), modpackGroup };
}
function ok(i: number, summary = release) {
  return { serverId: 'srv_' + i, status: 'ok', summary };
}

it('checks group zero once, maps out-of-order rows by ID and keeps a distinct review for each server', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(release);
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    results: [
      { serverId: 'srv_4', status: 'unavailable', summary: null },
      { serverId: 'srv_3', status: 'incompatible', summary: null },
      {
        serverId: 'srv_2',
        status: 'unknown',
        summary: { ...release, current: null, update: null },
      },
      ok(1, { ...release, current: { id: 'diff0001', versionNumber: '0.7' } }),
      ok(0, { ...release, update: null }),
    ],
  });
  const rows = [0, 1, 2, 3, 4].map((i) => grouped(i));
  const { user, change } = setup(rows);
  expect(post).not.toHaveBeenCalled();
  button().focus();
  await user.keyboard('{Enter}');
  await screen.findByRole('list');
  expect(get).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledExactlyOnceWith(
    '/modpacks/updates',
    { serverIds: rows.map((r) => r.id) },
    { signal: expect.any(AbortSignal) },
  );
  expect(screen.getByRole('status')).toHaveTextContent(
    '5 of 5 checked · 1 update · 1 unknown · 1 incompatible · 1 unavailable',
  );
  expect(screen.getAllByText(/No newer stable/)).toHaveLength(1);
  expect(screen.getByText(/incompatible with this Minecraft/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Open Mods for srv_2' })).toHaveAttribute(
    'href',
    '/servers/srv_2/mods',
  );
  expect(screen.getByRole('link', { name: 'Open Mods for srv_3' })).toHaveAttribute(
    'href',
    '/servers/srv_3/mods',
  );
  expect(screen.queryByRole('link', { name: /srv_4/ })).toBeNull();
  expect(screen.getAllByRole('listitem').map((row) => row.textContent!.slice(0, 5))).toEqual([
    'srv_1',
    'srv_0',
    'srv_2',
    'srv_3',
    'srv_4',
  ]);
  change(rows.map((row) => ({ ...row, playersOnline: 2 })));
  const link = screen.getByRole('link', { name: 'Review update for srv_1' });
  await user.click(link);
  expect(JSON.parse(screen.getByTestId('location').textContent!).state.packUpdate).toEqual({
    serverId: 'srv_1',
    projectId: 'Pack0001',
    expectedVersion: 'diff0001',
    versionId: 'v0000002',
  });
  expect(post).toHaveBeenCalledOnce();
});

it.each([
  ['missing', [ok(0)]],
  ['duplicate', [ok(1), ok(1)]],
  ['foreign', [ok(0), ok(9)]],
  ['extra', [ok(0), ok(1), ok(9)]],
  ['inconsistent', [ok(0), { ...ok(1), status: 'unknown' }]],
])('rejects %s batch rows together and preserves an independent check', async (_, results) => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValue({ ...release, project: { id: 'Alt00001', title: 'Alpine' } });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ results });
  const { user } = setup([grouped(0), grouped(1), grouped(2, 99)]);
  await user.click(button());
  await screen.findByRole('list');
  expect(screen.getByRole('status')).toHaveTextContent('3 of 3 checked · 1 update · 2 failed');
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByRole('link', { name: 'Review update for srv_2' })).toBeVisible();
  expect(screen.queryByText('Valley pack')).toBeNull();
  expect(post).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledExactlyOnceWith('/servers/srv_2/modpack/update', {
    signal: expect.any(AbortSignal),
  });
});

it('uses one request for a full page and distinguishes even identical names and addresses', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => ({
    ...grouped(i),
    name: 'Match',
    primaryAddress: 'localhost:25565',
  }));
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ results: rows.map((_, i) => ok(i)).reverse() });
  const { user } = setup(rows);
  await user.click(button());
  const list = await screen.findByRole('list');
  expect(post).toHaveBeenCalledOnce();
  expect(list.children).toHaveLength(24);
  expect(screen.getByRole('status')).toHaveTextContent('24 of 24 checked · 24 updates');
  expect(screen.getByRole('link', { name: 'Review update for Match (srv_0)' })).toHaveAttribute(
    'href',
    '/servers/srv_0/mods',
  );
  expect(screen.getByRole('link', { name: 'Review update for Match (srv_23)' })).toHaveAttribute(
    'href',
    '/servers/srv_23/mods',
  );
});

it('limits mixed groups to two in flight and counts finished servers on cancellation', async () => {
  const { work, get } = pending();
  let finish!: (data: unknown) => void;
  const post = vi
    .spyOn(api, 'post')
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockReturnValueOnce(new Promise(() => {}));
  const { user } = setup([
    grouped(0),
    server('srv_1'),
    grouped(2),
    grouped(3, 2),
    grouped(4, 2),
    server('srv_5'),
  ]);
  await user.click(button());
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0]?.[1]).toEqual({ serverIds: ['srv_0', 'srv_2'] });
  expect(get).toHaveBeenCalledOnce();
  await act(async () =>
    finish({ results: [ok(2, { ...release, update: null }), ok(0, { ...release, update: null })] }),
  );
  expect(screen.getByRole('status')).toHaveTextContent('2 of 6 checked');
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1]?.[1]).toEqual({ serverIds: ['srv_3', 'srv_4'] });
  await user.click(screen.getByRole('button', { name: 'Cancel check' }));
  expect(post.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
  expect(work[0]!.signal?.aborted).toBe(true);
  await act(async () => work[0]!.finish(release));
  expect(get).toHaveBeenCalledOnce();
  expect(screen.getByRole('status')).toHaveTextContent('Check cancelled. 2 of 6 checked');
  expect(screen.getByRole('status')).not.toHaveTextContent('0 updates');
  expect(result().children).toHaveLength(2);
});

it.each(['group', 'session'])('discards pending and finished work on %s change', async (kind) => {
  const rows = [grouped(0), grouped(1)];
  let session = new AbortController();
  vi.spyOn(api, 'sessionSignal', 'get').mockImplementation(() => session.signal);
  let finish!: (data: unknown) => void;
  const data = { results: [ok(0), ok(1)] };
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce(data)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  const { user, change } = setup(rows);
  const invalidate = (group: number) => {
    if (kind === 'session') {
      const previous = session;
      session = new AbortController();
      act(() => previous.abort());
    } else change(rows.map((server) => ({ ...server, modpackGroup: group })));
  };
  await user.click(button());
  const link = await screen.findByRole('link', { name: 'Review update for srv_1' });
  link.focus();
  invalidate(7);
  expect(button()).toHaveFocus();
  expect(screen.queryByRole('list')).toBeNull();
  await user.click(button());
  invalidate(8);
  expect(post.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
  await act(async () => finish(data));
  expect(screen.queryByRole('list')).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
});
