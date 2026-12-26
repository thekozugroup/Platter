import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModpackWatch, ModpackWatchBadge, Server } from '@platter/shared';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';
import { DailyPackChecks } from '@/components/mods/daily-pack-checks';
import { PackWatchList } from '@/components/servers/pack-watch-list';

const viewer = vi.hoisted(() => ({ user: { id: 'usr_1' }, isAdmin: false }));
vi.mock('@/lib/auth', () => ({ useAuth: () => viewer }));

const server = {
  id: 'srv_1',
  ownerId: 'usr_1',
  status: 'offline',
  permissions: ['server.view', 'server.update'],
  variables: {
    MODRINTH_MODPACK: 'Pack1234',
    MODRINTH_VERSION: 'Trail105',
    MODRINTH_LOADER: 'fabric',
    VERSION: '1.21.1',
  },
} satisfies Pick<Server, 'id' | 'ownerId' | 'status' | 'permissions' | 'variables'>;
const pin = {
  projectId: 'Pack1234',
  versionId: 'Trail105',
  loader: 'fabric',
  gameVersion: '1.21.1',
} as const;
const off: ModpackWatch = {
  serverId: server.id,
  revision: null,
  state: 'off',
  pin,
  status: null,
  checkedAt: null,
  nextCheckAt: null,
  summary: null,
};
const revision = '409ff40d-6a01-4fa3-864d-818da7d29956';
const checkedAt = '2026-11-10T00:00:00Z';
const enabled: ModpackWatch = {
  ...off,
  revision,
  state: 'on',
  checkedAt,
  nextCheckAt: '2026-11-11T00:00:00Z',
  status: 'ok',
  summary: {
    project: { id: pin.projectId, title: 'Trail mix' },
    current: { id: pin.versionId, versionNumber: '1.0.5' },
    update: { id: 'Trail110', versionNumber: '1.1.0' },
  },
};
const endpoint = '/servers/srv_1/modpack/watch';

function setting(initial: ModpackWatch = off) {
  const get = vi.spyOn(api, 'get').mockResolvedValue(initial);
  const put = vi.spyOn(api, 'put').mockResolvedValue(enabled);
  const client = createQueryClient();
  const view = (row = server) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/servers/srv_1/mods#pack-checks']}>
        <DailyPackChecks server={row} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(view());
  return { get, put, user: userEvent.setup(), update: (row = server) => rerender(view(row)) };
}
const button = (name: string) => screen.findByRole('button', { name });

beforeEach(() => {
  viewer.user.id = server.ownerId;
  viewer.isAdmin = false;
});
afterEach(() => vi.restoreAllMocks());

describe('daily pack checks', () => {
  it('reads only local state, supports cancel, then confirms the displayed pin and ends checks with a fresh revision', async () => {
    const { user, get, put } = setting();
    const setup = await button('Set up daily checks');
    expect(screen.getByRole('heading', { name: 'Daily pack checks' })).toHaveFocus();
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await user.click(setup);
    const review = screen.getByRole('region', { name: 'Daily pack checks' });
    for (const field of [
      'Pack1234',
      'Trail105',
      '1.21.1',
      'Fabric',
      'sign out',
      'project ID',
      'never downloads',
    ]) {
      expect(review).toHaveTextContent(field);
    }
    expect(screen.getByText('Trail105').parentElement).toHaveFocus();
    await user.click(await button('Cancel'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Set up daily checks' })).toHaveFocus(),
    );
    expect(put).not.toHaveBeenCalled();
    await user.click(await button('Set up daily checks'));
    await user.click(await button('Enable daily checks'));
    expect(put).toHaveBeenCalledWith(endpoint, { enabled: true, expectedRevision: null, pin });
    expect(await screen.findByText(/newer stable release/)).toHaveTextContent('1.1.0');
    expect(screen.getByText(/Last attempt/)).toHaveTextContent('Last attempt');
    put.mockResolvedValueOnce({ ...off, revision });
    await user.click(await button('Stop daily checks'));
    expect(put).toHaveBeenLastCalledWith(endpoint, { enabled: false, expectedRevision: revision });
    expect(await button('Set up daily checks')).toBeEnabled();
    expect(screen.queryByText(/1\.1\.0/)).toBeNull();
    expect(get).toHaveBeenCalledOnce();
  });

  it('requires a fresh, deliberate review after an external change', async () => {
    const { user, get, put } = setting();
    put.mockRejectedValueOnce(new ApiError({ code: 'conflict', status: 409, message: 'Changed' }));
    await user.click(await button('Set up daily checks'));
    await user.click(await button('Enable daily checks'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed/);
    expect(screen.queryByRole('button', { name: 'Enable daily checks' })).toBeNull();
    get.mockResolvedValueOnce({ ...off, revision });
    await user.click(await button('Refresh daily checks'));
    expect(await button('Set up daily checks')).toBeEnabled();
    expect(put).toHaveBeenCalledOnce();
    await user.click(await button('Set up daily checks'));
    await user.click(await button('Enable daily checks'));
    expect(put).toHaveBeenLastCalledWith(endpoint, {
      enabled: true,
      expectedRevision: revision,
      pin,
    });
    await button('Stop daily checks');
  });

  it('drops the prompt if an operator stages a new version in another tab', async () => {
    const { user, update, put } = setting();
    await user.click(await button('Set up daily checks'));
    await button('Enable daily checks');
    update({ ...server, variables: { ...server.variables, MODRINTH_VERSION: 'Trail110' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed/);
    expect(screen.queryByText('Trail105')).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('does not request an editor’s private daily result, and hides it after an administrator loses access', async () => {
    viewer.user.id = 'usr_2';
    const { get, update } = setting(enabled);
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByRole('region')).toBeNull();
    viewer.isAdmin = true;
    update();
    expect(await screen.findByText(/newer stable release/)).toHaveTextContent('1.1.0');
    viewer.isAdmin = false;
    update();
    expect(screen.queryByRole('region')).toBeNull();
    expect(get).toHaveBeenCalledOnce();
  });

  it('does not offer implicit resumption or show a successful result for a failed check', async () => {
    const { user, put } = setting({ ...off, state: 'paused', revision });
    expect(await screen.findByText(/Checks paused/)).toBeVisible();
    await user.click(await button('Review daily checks'));
    expect(put).not.toHaveBeenCalled();
    put.mockResolvedValueOnce({ ...enabled, status: 'failed', summary: null });
    await user.click(await button('Enable daily checks'));
    expect(await screen.findByText(/last daily check failed/)).toBeVisible();
    expect(screen.queryByText(/newer stable/)).toBeNull();
    expect(await button('Stop daily checks')).toBeEnabled();
  });

  it('explains unsupported pins without sending an edit', async () => {
    const { put } = setting({ ...off, pin: null, state: 'unsupported' });
    expect(await screen.findByText(/Choose an exact Modrinth release/)).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('daily results on a server list', () => {
  it('prioritizes updates, separates duplicate names and keeps background navigation local', async () => {
    const get = vi.spyOn(api, 'get');
    const user = userEvent.setup();
    const statuses: ModpackWatchBadge['status'][] = [
      'waiting',
      'unknown',
      'current',
      'paused',
      'update',
      'failed',
      'incompatible',
    ];
    const servers = statuses.map((status, index) => ({
      name: index < 4 ? 'Same' : 'World ' + index,
      id: 'srv_' + index,
      modpackWatch: {
        status,
        checkedAt: ['waiting', 'paused'].includes(status) ? null : checkedAt,
      },
    }));
    const { rerender } = render(
      <MemoryRouter>
        <PackWatchList servers={servers} />
      </MemoryRouter>,
    );
    const section = within(screen.getByRole('region', { name: 'Daily pack checks' }));
    const links = section.getAllByRole('link');
    expect(links).toHaveLength(4);
    expect(links[0]).toHaveAccessibleName(/World 4.*Update available/);
    expect(links[0]).toHaveAttribute('href', '/servers/srv_4/mods#pack-checks');
    await user.click(await button('Show all 7 checks'));
    expect(section.getAllByRole('link')).toHaveLength(7);
    expect(section.getByRole('link', { name: /Same.*srv_2/ })).toHaveTextContent('No newer match');
    expect(get).not.toHaveBeenCalled();
    rerender(
      <MemoryRouter>
        <PackWatchList servers={[]} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('region')).toBeNull();
  });
});
