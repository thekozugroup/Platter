import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerAllocation } from '@platter/shared';
import { PortTable, type PortTableProps } from '@/components/network/port-table';
import { AdvancedModeProvider } from '@/lib/advanced-mode';
import { api } from '@/lib/api-client';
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
        <PortTable server={next} />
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
  expect(screen.queryByText('Reachable on your local network')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Change port for Game' }));
  const dialog = within(await screen.findByRole('dialog'));
  const form = dialog.getByRole('spinbutton').closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  await dialog.findByText('Game and API ports changed to 7777');
  expect(patch).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Reachable on your local network')).toBeNull();
});
