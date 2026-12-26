import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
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
  scope.server.permissions = ['server.view', 'players.read'];
  scope.server.blueprintKey = 'minecraft-java';
});
afterEach(() => {
  vi.restoreAllMocks();
});

function fixture(name = 'Loader') {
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
            online: false,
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
