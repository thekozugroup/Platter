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
