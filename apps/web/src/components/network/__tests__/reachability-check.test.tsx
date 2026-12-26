import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { ServerAllocation } from '@platter/shared';
import { ReachabilityCheck } from '@/components/network/reachability-check';
import { api } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';

function entry(
  name: string,
  hostPort: number,
  protocol: 'tcp' | 'udp' = 'tcp',
  hostIp = '0.0.0.0',
): ServerAllocation {
  return { name, hostPort, hostIp, containerPort: hostPort, protocol, primary: name === 'game' };
}

function setup(allocations: ServerAllocation[], blueprintKey = 'minecraft-java') {
  const client = createQueryClient();
  const draw = (ports: ServerAllocation[]) => (
    <QueryClientProvider client={client}>
      <ReachabilityCheck serverId="srv_1" blueprintKey={blueprintKey} allocations={ports} />
    </QueryClientProvider>
  );
  const view = render(draw(allocations));
  return {
    user: userEvent.setup(),
    update: (ports: ServerAllocation[]) => view.rerender(draw(ports)),
  };
}

afterEach(() => vi.restoreAllMocks());

const reply = {
  host: '127.0.0.1',
  port: 25575,
  protocol: 'tcp',
  reachability: 'lan',
  latencyMs: 4,
  listening: true,
  connected: true,
  detail: 'TCP answered.',
  checkedAt: '2026-04-21T15:00:00.000Z',
};

it.each([
  ['rcon', '0.0.0.0'],
  ['restapi', '0.0.0.0'],
  ['RCON', '::'],
  ['game', '127.0.0.1'],
  ['game', '127.20.40.10'],
  ['game', '::1'],
  ['game', '::ffff:127.0.0.1'],
])('keeps %s on %s private even after it answers Platter', async (name, host) => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(reply);
  const { user } = setup([entry(name, 25575, 'tcp', host)]);
  expect(screen.getByText(/Never forward it/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Run the check' }));
  const result = within(screen.getByRole('status'));
  expect(await result.findByRole('heading', { name: 'Answered from Platter' })).toBeVisible();
  expect(result.queryByText(/forward|firewall|reachable on your local network/i)).toBeNull();
  expect(screen.queryByText(/Players join on|If you use port forwarding/)).toBeNull();
  expect(get).toHaveBeenCalledWith(
    '/servers/srv_1/network/reachability',
    expect.objectContaining({ query: { portName: name } }),
  );
});

it('withdraws game advice and stale results when selecting a different port', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(reply);
  const game = entry('game', 25565);
  const { user, update } = setup([game, entry('rcon', 25575), entry('custom', 25577)]);
  expect(screen.getByText(/Players join on 25565 TCP/)).toBeVisible();
  const select = screen.getByRole('combobox', { name: 'Port to test' });
  await user.selectOptions(select, 'rcon');
  expect(screen.queryByText(/Players join on/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Run the check' }));
  expect(await screen.findByText('Answered from Platter')).toBeVisible();
  await user.selectOptions(select, 'custom');
  expect(screen.queryByText(/Answered from Platter|Players join on|forward/i)).toBeNull();
  expect(screen.getByText(/additional service/)).toBeVisible();
  update([game]);
  expect(screen.getByText(/Players join on 25565 TCP/)).toBeVisible();
  get.mockResolvedValue({ ...reply, port: 25565 });
  await user.click(screen.getByRole('button', { name: 'Run the check' }));
  expect(await screen.findByText('Answered from Platter')).toBeVisible();
  expect(get).toHaveBeenLastCalledWith(
    '/servers/srv_1/network/reachability',
    expect.objectContaining({ query: { portName: 'game' } }),
  );
});

it('lists all Satisfactory transports only when the player ports agree and messaging is separate', async () => {
  const game = entry('game', 7777, 'udp');
  const apiPort = entry('api', 7777);
  const messaging = entry('messaging', 8888);
  const { user, update } = setup([game, apiPort, messaging], 'satisfactory');
  const access = /7777 UDP and TCP.*8888 TCP/;
  expect(screen.getByText(access)).toBeVisible();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Port to test' }), 'api');
  expect(screen.getByText(access)).toBeVisible();
  for (const ports of [
    [game, entry('api', 7778), messaging],
    [game, apiPort],
    [game, apiPort, entry('messaging', 7777)],
    [game, apiPort, entry('messaging', 8888, 'tcp', '127.0.0.1')],
    [game, apiPort, entry('messaging', 8888, 'udp')],
  ]) {
    update(ports);
    expect(screen.queryByText(access)).toBeNull();
    expect(screen.queryByText(/If you use port forwarding/)).toBeNull();
    expect(screen.getByText(/Check the factory ports/)).toBeVisible();
  }
});

it('tests the Bedrock signaling listener first without inferring a working gameplay route', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ ...reply, port: 25180 });
  const game = entry('game', 25180, 'udp');
  const signal = entry('signal', 25180);
  const { user, update } = setup([game, signal], 'minecraft-bedrock');
  const select = screen.getByRole('combobox', { name: 'Port to test' });
  expect(select).toHaveValue('signal');
  expect(screen.getByText(/A TCP check cannot confirm gameplay/)).toBeVisible();
  expect(get).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Run the check' }));
  expect(await screen.findByText('Answered from Platter')).toBeVisible();
  expect(get).toHaveBeenCalledWith(
    '/servers/srv_1/network/reachability',
    expect.objectContaining({ query: { portName: 'signal' } }),
  );
  await user.selectOptions(select, 'game');
  expect(screen.queryByText('Answered from Platter')).toBeNull();
  expect(screen.getByText(/25180 TCP to connect and 25180 UDP to play/)).toBeVisible();
  update([game, entry('signal', 25182)]);
  expect(screen.queryByText(/If you use port forwarding/)).toBeNull();
  update([game]);
  expect(screen.getByText(/Only UDP is reserved/)).toBeVisible();
});
