import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, within, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import type { PlayerRoster } from '@/hooks/use-players';
import { MemoryRouter } from 'react-router';
import { createQueryClient } from '@/lib/query';
import { api } from '@/lib/api-client';
import { PlayersPage } from '@/pages/server/PlayersPage';

const scope = vi.hoisted(() => ({
  server: {
    id: 'srv_test',
    name: 'Private garden',
    permissions: [] as string[],
    blueprintKey: 'minecraft-java',
  },
  status: 'running',
}));

vi.mock('@/pages/server/ServerLayout', () => ({
  useServerScope: () => scope,
  SECTION_HEADING: '',
}));

beforeEach(() => {
  scope.status = 'running';
  scope.server.permissions = ['server.view', 'players.read'];
  scope.server.blueprintKey = 'minecraft-java';
});
afterEach(() => {
  vi.restoreAllMocks();
});

function fixture(name = 'Loader', response: Partial<PlayerRoster> = {}) {
  const client = createQueryClient();
  const get = vi.spyOn(api, 'get').mockImplementation(async (path) => {
    if (path.endsWith('/players'))
      return {
        source: 'logs',
        onlineCount: 0,
        maxPlayers: null,
        unavailable: null,
        unavailableMessage: null,
        whitelistEnabled: null,
        players: [
          {
            name,
            online: !!response.onlineCount,
            sessions: 3,
            playtimeMs: 89000,
            firstSeen: '2026-02-01T12:00:00Z',
            lastSeen: '2026-02-01T13:04:00Z',
            onlineSince: null,
            op: false,
            operatorLevel: null,
            banned: false,
            banReason: null,
            whitelisted: false,
          },
        ],
        ...response,
      };
    if (path.endsWith('/whitelist')) return { enabled: true, names: ['Alice'], live: true };
    if (path.endsWith('/bans'))
      return {
        players: [],
        ips: [{ target: '192.0.2.4', source: null, reason: null }],
        live: true,
      };
    throw new Error('Unexpected read ' + path);
  });
  const page = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <PlayersPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(page());
  return { get, client, refresh: () => view.rerender(page()) };
}

describe('player records', () => {
  it('never requests player data with only server.view', async () => {
    scope.server.permissions = ['server.view'];
    const { get } = fixture();
    expect(screen.getByRole('status')).toHaveTextContent('access to player records');
    expect(get).not.toHaveBeenCalled();
  });

  it('makes a roster read-only without console access and drops records on revocation', async () => {
    const { client, refresh } = fixture();
    await screen.findByText('Loader');
    await screen.findByText('192.0.2.4');
    expect(screen.getByText(/You can see these lists/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /kick|make operator/i })).toBeNull();
    scope.server.permissions = ['server.view'];
    refresh();
    expect(screen.queryByText('192.0.2.4')).toBeNull();
    expect(screen.queryByText('Loader')).toBeNull();
    await waitFor(() =>
      expect(
        client.getQueryCache().findAll({ queryKey: ['servers', 'srv_test', 'players'] }),
      ).toHaveLength(0),
    );
  });

  it.each([
    'factorio',
    'rust',
    'dont-starve-together',
    'counter-strike-2',
    'terraria',
    'minecraft-bedrock',
  ])('keeps %s display names without requesting Minecraft moderation files', async (key) => {
    scope.server.blueprintKey = key;
    scope.server.permissions.push('console.write');
    const { get } = fixture('𠮷 South Station');
    expect(await screen.findByText('𠮷 South Station')).toBeVisible();
    expect(screen.getByText('𠮷')).toBeInTheDocument();
    expect(screen.getByText(/Observed online/)).toBeVisible();
    expect(screen.queryByText('Who is allowed in')).toBeNull();
    expect(screen.queryByRole('button', { name: /kick|ban/i })).toBeNull();
    expect(get.mock.calls.map((call) => call[0])).toEqual(['/servers/srv_test/players']);
  });

  it('shows Valheim sightings without fabricated departures, counts or durations', async () => {
    scope.server.blueprintKey = 'valheim';
    const { get } = fixture('Elsa Forge');
    await screen.findByText('Elsa Forge');
    expect(screen.getByText(/First seen/)).toHaveTextContent(/Last seen/);
    expect(screen.queryByText(/Observed online|3 sessions|played$/)).toBeNull();
    expect(screen.queryByRole('button', { name: /kick|ban/i })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('live Java roster and commands', () => {
  const live: Partial<PlayerRoster> = {
    source: 'query',
    onlineCount: 1,
    maxPlayers: 12,
    namesComplete: true,
  };
  beforeEach(() => {
    scope.server.permissions.push('console.write');
  });

  it('keeps Query names and counts when RCON fails and explains every disabled action', async () => {
    fixture('Ada', { ...live, actionsUnavailable: 'auth_failed' });
    await screen.findByText('Query · 1 of 12 slots in use');
    expect(screen.getAllByText('Ada')).toHaveLength(2);
    expect(screen.queryByText('Player list unavailable')).toBeNull();
    expect(screen.getByText('Player commands unavailable')).toBeVisible();
    const kicks = screen.getAllByRole('button', { name: 'Kick' });
    expect(kicks).toHaveLength(2);
    expect(kicks[0]?.getAttribute('aria-describedby')).not.toEqual(
      kicks[1]?.getAttribute('aria-describedby'),
    );
    for (const action of [
      ...kicks,
      screen.getByRole('button', { name: 'Grant' }),
      screen.getByRole('button', { name: 'Ban address' }),
    ]) {
      expect(action).toBeDisabled();
      expect(action).toHaveAccessibleDescription(/RCON rejected the password/);
    }
    expect(screen.getByLabelText('Make someone an operator')).toBeDisabled();
  });

  it('does not assume command access from an older Query response', async () => {
    fixture('Ada', live);
    await screen.findByText('Query · 1 of 12 slots in use');
    expect(screen.getByText(/RCON status unknown/)).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Ban' })[0]).toBeDisabled();
  });

  it.each(['query', 'rcon'] as const)(
    'uses %s totals when names are incomplete even if a previous name happens to match the count',
    async (source) => {
      fixture('Ada', { ...live, source, namesComplete: false, actionsUnavailable: null });
      await screen.findByText(/Some names may be missing/);
      const online = within(screen.getByRole('region', { name: 'Online now' }));
      expect(online.getByText(/1 of 12 slots in use/)).toBeVisible();
      expect(online.getByText('Possibly online')).toBeVisible();
      expect(online.queryByText('Online')).toBeNull();
      expect(online.getByRole('button', { name: 'Kick' })).toBeEnabled();
    },
  );

  it('distinguishes a hidden list from an empty server without namesComplete', async () => {
    fixture('Ada', { source: 'query', actionsUnavailable: 'timeout', onlineCount: 7, players: [] });
    expect(await screen.findByText('Query · 7 players online')).toBeVisible();
    expect(screen.getByText('Player names unavailable')).toBeVisible();
    expect(screen.queryByText(/No players have joined/)).toBeNull();
    expect(screen.queryByText('Nobody is playing')).toBeNull();
  });

  it('retains genuine empty results and restricts management by permission', async () => {
    scope.server.permissions = ['players.read'];
    fixture('Ada', { ...live, actionsUnavailable: null, onlineCount: 0 });
    expect(await screen.findByText('Nobody is playing')).toBeVisible();
    expect(screen.getByText('Query · 0 of 12 slots in use')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Kick' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Grant' })).toBeDisabled();
  });

  it('cancels a stale kick dialog on RCON loss and requires a new confirmation on recovery', async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, 'post');
    const { client } = fixture('Ada', { ...live, actionsUnavailable: null });
    const key = ['servers', 'srv_test', 'players', true];
    const online = within(screen.getByRole('region', { name: 'Online now' }));
    await user.click(await online.findByRole('button', { name: 'Kick' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    const old = client.getQueryData<PlayerRoster>(key)!;
    act(() => {
      client.setQueryData(key, { ...old, actionsUnavailable: 'timeout' });
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(online.getByRole('button', { name: 'Kick' })).toBeDisabled();
    act(() => {
      client.setQueryData(key, old);
    });
    await waitFor(() => expect(online.getByRole('button', { name: 'Kick' })).toBeEnabled());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('drops an operator confirmation on permission loss and immediately blocks controls while stopping', async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, 'post');
    const { refresh } = fixture('Ada', { ...live, actionsUnavailable: null });
    await screen.findByText('Query · 1 of 12 slots in use');
    await user.type(screen.getByLabelText('Make someone an operator'), 'Someone');
    await user.click(screen.getByRole('button', { name: 'Grant' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    scope.server.permissions = ['players.read'];
    refresh();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    scope.server.permissions.push('console.write');
    scope.status = 'stopping';
    refresh();
    expect(screen.queryByText('Query · 1 of 12 slots in use')).toBeNull();
    expect(screen.getByRole('button', { name: 'Grant' })).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
  });
});
