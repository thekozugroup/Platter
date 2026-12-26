import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerAllocation } from '@platter/shared';
import { PortTable, type PortTableProps } from '@/components/network/port-table';
import { AdvancedModeProvider } from '@/lib/advanced-mode';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';

const factory: PortTableProps['server'] = {
  id: 'srv_1',
  status: 'offline',
  permissions: ['server.view', 'settings.write'],
  blueprintKey: 'satisfactory',
};

function entry(name: string, hostPort: number, protocol: 'tcp' | 'udp' = 'tcp'): ServerAllocation {
  return {
    name,
    hostIp: '0.0.0.0',
    hostPort,
    containerPort: hostPort,
    primary: name === 'game',
    protocol,
  };
}

function setup(rows: ServerAllocation[], server = factory, wide = false) {
  const media = window.matchMedia('');
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...media,
    matches: wide && query.includes('768px'),
  }));
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const get = vi.spyOn(api, 'get').mockResolvedValue({ data: rows });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({
    allocation: entry('api', 7777),
    pairedAllocation: entry('game', 7777, 'udp'),
    requiresRestart: false,
  });
  const draw = (next: PortTableProps['server']) => (
    <QueryClientProvider client={client}>
      <AdvancedModeProvider>
        <MemoryRouter>
          <PortTable server={next} />
        </MemoryRouter>
      </AdvancedModeProvider>
    </QueryClientProvider>
  );
  const rendered = render(draw(server));
  return {
    client,
    patch,
    get,
    user: userEvent.setup(),
    update: (next: PortTableProps['server']) => rendered.rerender(draw(next)),
  };
}

const legacy = [entry('game', 7777, 'udp'), entry('api', 7778), entry('messaging', 8888)];
const paired = [entry('game', 7777, 'udp'), entry('api', 7777), entry('messaging', 8888)];

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe.each([true, false])('Satisfactory ports (wide=%s)', (wide) => {
  it('explains both transports in easy mode and repairs a split using the existing game number', async () => {
    const { user, patch, get, client } = setup(legacy, factory, wide);
    expect(
      await screen.findByText('Game and Server API need the same port number'),
    ).toBeInTheDocument();
    expect(screen.getByText('Reliable messaging')).toBeVisible();
    expect(screen.getAllByRole('button', { name: /change port for/i })).toHaveLength(3);
    const gameProbeKey = ['servers', factory.id, 'network', 'reachability', 'game'];
    const apiProbeKey = ['servers', factory.id, 'network', 'reachability', 'api'];
    const statsKey = queryKeys.servers.stats(factory.id);
    const detailKey = queryKeys.servers.detail(factory.id);
    const listKey = queryKeys.servers.list({});
    for (const key of [gameProbeKey, apiProbeKey, statsKey, detailKey, listKey]) {
      client.setQueryData(key, {
        reachability: 'lan',
        host: '127.0.0.1',
        port: 7777,
        detail: 'Checked',
      });
    }
    await user.click(screen.getByRole('button', { name: 'Change port for Server API' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/Game uses 7777 UDP. Server API uses 7778 TCP/)).toBeVisible();
    expect(dialog.getByRole('spinbutton', { name: 'New port' })).toHaveValue(7777);
    get.mockResolvedValue({ data: paired });
    await user.click(dialog.getByRole('button', { name: 'Change both' }));
    expect(await dialog.findByText('Game and API ports changed to 7777')).toBeVisible();
    expect(patch).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/network/allocations/api', {
      hostPort: 7777,
    });
    expect(client.getQueryData(gameProbeKey)).toBeUndefined();
    expect(client.getQueryData(apiProbeKey)).toBeUndefined();
    expect(client.getQueryState(detailKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(statsKey)?.isInvalidated).toBe(false);
    expect(get.mock.calls.map(([path]) => path)).toEqual(
      Array(2).fill('/servers/srv_1/network/allocations'),
    );
    await user.click(dialog.getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(screen.queryByText(/Game and Server API need/)).not.toBeInTheDocument(),
    );
  });
  it('keeps the original game value actionable when the API number is different', async () => {
    const { user, patch } = setup(legacy, factory, wide);
    await user.click(await screen.findByRole('button', { name: 'Change port for Game' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('button', { name: 'Change both' })).toBeEnabled();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(patch).not.toHaveBeenCalled();
  });
  it('keeps all port purposes and probes visible without offering writes to readers or a live server', async () => {
    const { update, user, patch } = setup(legacy, factory, wide);
    await user.click(await screen.findByRole('button', { name: 'Change port for Game' }));
    expect(await screen.findByRole('dialog')).toBeVisible();
    update({ ...factory, permissions: ['server.view'] });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: /change port for/i })).toBeNull();
    expect(screen.getAllByRole('button', { name: /check whether/i })).toHaveLength(3);
    update({ ...factory, status: 'running' });
    expect(screen.queryByRole('button', { name: /change port for/i })).toBeNull();
    expect(screen.getByText(/Ask an operator to stop/)).toBeVisible();
    expect(patch).not.toHaveBeenCalled();
  });
});

it('edits the separate messaging port without moving the game pair', async () => {
  const { user, patch } = setup(paired);
  patch.mockResolvedValue({ allocation: entry('messaging', 8989), requiresRestart: false });
  await user.click(
    await screen.findByRole('button', { name: 'Change port for Reliable messaging' }),
  );
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/Choose a different number from the game port/)).toBeVisible();
  const change = dialog.getByRole('button', { name: 'Change port' });
  expect(change).toBeDisabled();
  fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: '8989' } });
  await user.click(change);
  expect(await dialog.findByText('Port changed to 8989')).toBeVisible();
  expect(patch).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/network/allocations/messaging', {
    hostPort: 8989,
  });
});

it('tells a Minecraft operator to keep RCON private and gates write controls on settings access', async () => {
  localStorage.setItem('platter.advanced-mode', 'on');
  const { user, update } = setup([entry('game', 25565), entry('rcon', 25575)], {
    ...factory,
    blueprintKey: 'minecraft-java',
    status: 'running',
  });
  await user.click(await screen.findByRole('button', { name: 'Change port for RCON' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/Never forward this port/)).toBeVisible();
  expect(dialog.queryByText(/address players type/)).toBeNull();
  update({ ...factory, blueprintKey: 'minecraft-java', permissions: ['server.view'] });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('button', { name: /change port for/i })).toBeNull();
});

it('ignores a mismatched probe and submits only once on repeated form events', async () => {
  const { user, client, patch } = setup(legacy);
  await screen.findByText('Server API');
  await act(async () => {
    client.setQueryData(['servers', factory.id, 'network', 'reachability', 'api'], {
      reachability: 'lan',
      host: '127.0.0.1',
      port: 7777,
      protocol: 'tcp',
      detail: 'Old API',
    });
  });
  expect(screen.queryByText('Answered from Platter')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Change port for Game' }));
  const dialog = within(await screen.findByRole('dialog'));
  const form = dialog.getByRole('spinbutton').closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  await dialog.findByText('Game and API ports changed to 7777');
  expect(patch).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Answered from Platter')).toBeNull();
});

const bedrock: PortTableProps['server'] = {
  id: 'srv_bedrock',
  status: 'offline',
  permissions: ['settings.write', 'server.view', 'server.update'],
  blueprintKey: 'minecraft-bedrock',
  settingsRevision: 'a'.repeat(43),
  variables: { VERSION: 'LATEST' },
};
const udp = { ...entry('game', 25180, 'udp'), containerPort: 19132 };
const modern = [entry('game', 25180, 'udp'), entry('signal', 25180)];

describe.each([true, false])('Bedrock ports (wide=%s)', (wide) => {
  it('requires explicit consent, validates an address and refreshes both bindings and server settings', async () => {
    const { get, user, patch, client } = setup([udp], bedrock, wide);
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      allocation: modern[0],
      pairedAllocation: modern[1],
      requiresRestart: false,
    });
    const detail = queryKeys.servers.detail(bedrock.id);
    const probe = ['servers', bedrock.id, 'network', 'reachability', 'game'];
    client.setQueryData(detail, bedrock);
    client.setQueryData(probe, { reachability: 'lan' });
    await user.click(await screen.findByRole('button', { name: 'Set up TCP' }));
    const input = screen.getByRole('textbox', { name: 'Player-facing IPv4 address' });
    const submit = screen.getByRole('button', { name: 'Enable TCP on 25180' });
    expect(input).toHaveFocus();
    expect(submit).toBeDisabled();
    for (const ip of ['10.0.0.1:25180', '127.0.0.1', '<public_ip>', 'node.local']) {
      fireEvent.change(input, { target: { value: ip } });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(submit).toBeDisabled();
      fireEvent.submit(screen.getByRole('form', { name: 'Set up Bedrock TCP' }));
    }
    expect(post).not.toHaveBeenCalled();
    get.mockResolvedValue({ data: modern });
    fireEvent.change(input, { target: { value: '192.0.2.5' } });
    const form = screen.getByRole('form', { name: 'Set up Bedrock TCP' });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(await screen.findByText(/TCP and UDP share port 25180/)).toBeVisible();
    expect(post).toHaveBeenCalledExactlyOnceWith('/servers/srv_bedrock/network/bedrock-signal', {
      expectedGamePort: 25180,
      expectedSettingsRevision: bedrock.settingsRevision,
      publicIp: '192.0.2.5',
      enableTcp: true,
    });
    expect(client.getQueryData(probe)).toBeUndefined();
    expect(client.getQueryState(detail)?.isInvalidated).toBe(true);
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText('Bedrock connection')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set up TCP' })).toBeNull();
  });

  it('edits the pair from either row without references to server management or separate ports', async () => {
    const { user, patch } = setup(modern, bedrock, wide);
    const moved = [entry('game', 25181, 'udp'), entry('signal', 25181)];
    patch.mockResolvedValue({
      allocation: moved[1],
      pairedAllocation: moved[0],
      requiresRestart: false,
    });
    for (const label of ['Game', 'Bedrock connection']) {
      await user.click(await screen.findByRole('button', { name: 'Change port for ' + label }));
      const dialog = within(await screen.findByRole('dialog', { name: 'Change Bedrock ports' }));
      expect(dialog.getByText(/Players use 25180 over TCP and UDP/)).toBeVisible();
      expect(dialog.queryByText(/API|messaging/)).toBeNull();
      if (label === 'Game') {
        await user.click(dialog.getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        continue;
      }
      fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: 25181 } });
      await user.click(dialog.getByRole('button', { name: 'Change both' }));
      expect(await dialog.findByText('TCP and UDP changed to 25181')).toBeVisible();
    }
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      '/servers/srv_bedrock/network/allocations/signal',
      { hostPort: 25181 },
    );
  });
});

it('discards approval on a settings change and never offers TCP to a live game or a limited user', async () => {
  const { update, user } = setup([udp], bedrock);
  const post = vi.spyOn(api, 'post');
  const open = () => screen.findByRole('button', { name: 'Set up TCP' });
  await user.click(await open());
  await user.type(screen.getByRole('textbox'), '192.0.2.2');
  update({ ...bedrock, settingsRevision: 'b'.repeat(43) });
  expect(screen.queryByRole('textbox')).toBeNull();
  const warning = screen.getByRole('alert');
  expect(warning).toHaveTextContent(
    'Settings or ports changed. Review the server and set up TCP again.',
  );
  await waitFor(() => expect(warning).toHaveFocus());
  update({ ...bedrock, settingsRevision: 'b'.repeat(43) });
  expect(warning).toBeVisible();
  await user.click(await open());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('textbox')).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Set up TCP' })).toHaveFocus());
  for (const missing of bedrock.permissions) {
    update({ ...bedrock, permissions: bedrock.permissions.filter((entry) => entry !== missing) });
    expect(await screen.findByText(/Ask a server or port administrator/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set up TCP' })).toBeNull();
  }
  update({ ...bedrock, status: 'running' });
  expect(await screen.findByText(/Stop the server to set up TCP/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Set up TCP|Change port/ })).toBeNull();
  update({ ...bedrock, variables: { VERSION: '1.21.0' } });
  expect(await screen.findByText(/keeps UDP only/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Set up TCP' })).toBeNull();
  update({ ...bedrock, variables: { VERSION: '1.26.60' } });
  expect(await screen.findByText(/1.26.70 onward/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Set up TCP' })).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('preserves the draft on a TCP conflict and never shows raw server text', async () => {
  const { user, patch } = setup([udp], bedrock);
  const post = vi
    .spyOn(api, 'post')
    .mockRejectedValue(
      new ApiError({ status: 409, code: 'no_allocation_available', message: 'private host' }),
    );
  await user.click(await screen.findByRole('button', { name: 'Set up TCP' }));
  await user.type(screen.getByRole('textbox'), '192.0.2.1');
  await user.click(screen.getByRole('button', { name: 'Enable TCP on 25180' }));
  expect(await screen.findByText(/That number is in use/)).toBeVisible();
  expect(screen.queryByText('private host')).toBeNull();
  expect(screen.getByRole('textbox')).toHaveValue('192.0.2.1');
  expect(post).toHaveBeenCalledTimes(1);
  expect(patch).not.toHaveBeenCalled();
});
