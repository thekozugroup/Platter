import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ServerStats } from '@platter/shared';
import { api } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';
import { MonitoringPage } from '@/pages/server/MonitoringPage';

const hooks = vi.hoisted(() => ({
  scope: vi.fn(),
  metrics: vi.fn(() => ({})),
  health: vi.fn(),
  chart: vi.fn(() => null),
}));
vi.mock('@/pages/server/ServerLayout', () => ({
  SECTION_HEADING: '',
  useServerScope: hooks.scope,
}));
vi.mock('@/hooks/use-metrics.js', () => ({ useMetricSeries: hooks.metrics }));
vi.mock('@/hooks/use-players.js', () => ({ useServerHealth: hooks.health }));
vi.mock('@/components/monitoring/resource-chart', () => ({
  RANGE_MS: { '6h': 21600000 },
  describeRange: () => '6 hours',
  ResourceChart: hooks.chart,
}));

const sample = (overrides: Partial<ServerStats> = {}): ServerStats => ({
  serverId: 'srv_one',
  status: 'running',
  cpuPercent: 25,
  memoryBytes: 128,
  memoryLimitBytes: 1024,
  diskBytes: 50,
  networkRxBytes: 0,
  networkTxBytes: 0,
  uptimeSeconds: 900,
  playersOnline: 2,
  playersMax: 10,
  sampledAt: new Date().toISOString(),
  ...overrides,
});
function setup() {
  const client = createQueryClient();
  const get = vi.spyOn(api, 'get').mockRejectedValue(new Error('down'));
  const state = {
    server: {
      id: 'srv_one',
      permissions: ['server.view', 'console.read'],
      limits: { cpuCores: 1, memoryMb: 512, diskMb: 512 },
      startedAt: null,
      lastCrashAt: null,
    },
    status: 'running',
    console: { connectionState: 'open', stats: null as ServerStats | null },
  };
  hooks.scope.mockImplementation(() => ({
    ...state,
    server: { ...state.server },
    console: { ...state.console },
  }));
  hooks.health.mockReturnValue({ data: { tps: { oneMinute: 18.5 } }, dataUpdatedAt: Date.now() });
  const page = () => (
    <QueryClientProvider client={client}>
      <MonitoringPage />
    </QueryClientProvider>
  );
  const { rerender } = render(page());
  return { get, state, update: () => rerender(page()) };
}
const button = () => screen.getByRole('button', { name: 'Check usage' });
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  hooks.metrics.mockReturnValue({});
  vi.useRealTimers();
});

it('distinguishes startup, quiet failure and reconnection from a stopped server', () => {
  vi.useFakeTimers();
  const { get, state, update } = setup();
  expect(screen.getByText('Waiting for the first sample.')).toBeVisible();
  expect(screen.queryByText(/the server is not running|nothing is running|turn RCON/i)).toBeNull();
  state.console.stats = sample();
  button().focus();
  update();
  expect(screen.getByRole('heading', { name: 'Right now' })).toHaveFocus();
  expect(screen.getByText('25.0%')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Check usage' })).toBeNull();
  act(() => {
    vi.advanceTimersByTime(20001);
  });
  expect(screen.getByText('Live readings paused.')).toBeVisible();
  expect(screen.queryByText('25.0%')).toBeNull();
  state.console.stats = sample({ cpuPercent: 64 });
  update();
  expect(screen.getByText('64.0%')).toBeVisible();
  state.console.connectionState = 'reconnecting';
  update();
  expect(screen.getByText('Live readings disconnected.')).toBeVisible();
  expect(screen.queryByText('64.0%')).toBeNull();
  expect(get).not.toHaveBeenCalled();
});
it('allows a viewer one manual reading, marks errors and hides it after revocation', async () => {
  const { get, state, update } = setup();
  state.server.permissions = ['server.view'];
  state.console.stats = sample({ cpuPercent: 88 });
  update();
  expect(screen.getByText(/Live readings need console access/)).toBeVisible();
  expect(screen.queryByText('88.0%')).toBeNull();
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(button());
  expect(await screen.findByText(/Could not read usage/)).toBeVisible();
  expect(get).toHaveBeenCalledOnce();
  get.mockResolvedValueOnce(sample());
  fireEvent.click(button());
  expect(await screen.findByText('25.0%')).toBeVisible();
  expect(screen.getByText(/One-time reading/)).toBeVisible();
  expect(get).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenLastCalledWith('/servers/srv_one/stats', {
    signal: expect.any(AbortSignal),
  });
  state.server.permissions = [];
  update();
  expect(screen.queryByText('25.0%')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check usage' })).toBeNull();
});
it('aborts a pending snapshot on a fresh live reading and discards its late response', async () => {
  const { get, state, update } = setup();
  let resolve!: (r: ServerStats) => void;
  get.mockReturnValueOnce(
    new Promise<ServerStats>((done) => {
      resolve = done;
    }),
  );
  const trigger = button();
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  await waitFor(() => expect(trigger).toHaveAttribute('aria-busy', 'true'));
  expect(get).toHaveBeenCalledOnce();
  state.console.stats = sample({ cpuPercent: 57 });
  update();
  await waitFor(() => expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true));
  await act(async () => resolve(sample({ cpuPercent: 99 })));
  expect(screen.getByText('57.0%')).toBeVisible();
  expect(screen.queryByText('99.0%')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Right now' })).toHaveFocus();
});
it('does not show samples from a different server or lifecycle or a stale tick rate', () => {
  vi.useFakeTimers();
  const { state, update } = setup();
  state.console.stats = sample({ serverId: 'srv_other' });
  update();
  expect(screen.queryByText('25.0%')).toBeNull();
  state.console.stats = sample({ status: 'offline' });
  update();
  expect(screen.queryByText('25.0%')).toBeNull();
  expect(screen.getByText('18.5')).toBeVisible();
  state.status = 'offline';
  update();
  expect(screen.queryByText('18.5')).toBeNull();
  state.status = 'running';
  update();
  act(() => {
    vi.advanceTimersByTime(45001);
  });
  expect(screen.queryByText('18.5')).toBeNull();
  hooks.health.mockReturnValue({
    isError: true,
    data: { tps: { oneMinute: 18.5 } },
    dataUpdatedAt: Date.now(),
  });
  state.console.stats = sample();
  update();
  expect(screen.queryByText('18.5')).toBeNull();
  expect(screen.getByText(/Could not read the tick rate/)).toBeVisible();
});
it('ignores log-only context updates and leaves the history chart alone on a live sample', () => {
  const { state, update } = setup();
  const initial = hooks.metrics.mock.calls.length;
  for (let i = 0; i < 30; i++) update();
  expect(hooks.metrics).toHaveBeenCalledTimes(initial);
  state.console.stats = sample();
  update();
  expect(screen.getByText('25.0%')).toBeVisible();
  expect(hooks.chart).toHaveBeenCalledOnce();
});

it('drops pending work when changing servers even if the next socket has not opened', async () => {
  const { get, state, update } = setup();
  let resolve!: (r: ServerStats) => void;
  get.mockReturnValueOnce(
    new Promise<ServerStats>((done) => {
      resolve = done;
    }),
  );
  fireEvent.click(button());
  await waitFor(() => expect(get).toHaveBeenCalledOnce());
  state.server.id = 'srv_other';
  state.console.stats = sample({ cpuPercent: 84 });
  update();
  await waitFor(() => expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true));
  await act(async () => resolve(sample({ cpuPercent: 99 })));
  expect(screen.queryByText(/^(84|99)\.0%$/)).toBeNull();
  expect(screen.getByText('Waiting for the first sample.')).toBeVisible();
});

it.each([-120000, 120000])(
  'ties freshness to the server clock offset by %i ms, not cache arrival',
  (skew) => {
    vi.useFakeTimers();
    const start = Date.now();
    const onServer = (delta: number) => new Date(start + skew + delta).toISOString();
    hooks.metrics.mockReturnValue({
      data: { serverId: 'srv_one', from: onServer(-3600000), to: onServer(0), points: [] },
      dataUpdatedAt: start,
    });
    const { state, update } = setup();
    state.console.stats = sample({ sampledAt: onServer(-30000) });
    update();
    expect(screen.queryByText('25.0%')).toBeNull();
    state.console.stats = sample({ sampledAt: onServer(-4000) });
    update();
    expect(screen.getByText('25.0%')).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(16001);
    });
    expect(screen.queryByText('25.0%')).toBeNull();
    // The original cached sample must not become fresh again on a rerender.
    state.console.stats = { ...state.console.stats };
    update();
    expect(screen.queryByText('25.0%')).toBeNull();
    state.console.stats = sample({ sampledAt: onServer(16001) });
    update();
    expect(screen.getByText('25.0%')).toBeVisible();
  },
);

it('does not assume stale or future-dated readings are fresh without a clock reference', () => {
  const { state, update } = setup();
  for (const skew of [-120000, 120000]) {
    state.console.stats = sample({ sampledAt: new Date(Date.now() + skew).toISOString() });
    update();
    expect(screen.queryByText('25.0%')).toBeNull();
  }
});

it('applies the same independent clock reference to a requested snapshot', async () => {
  const start = Date.now();
  hooks.metrics.mockReturnValue({
    data: {
      serverId: 'srv_one',
      from: new Date(start - 3720000).toISOString(),
      to: new Date(start - 120000).toISOString(),
      points: [],
    },
    dataUpdatedAt: start,
  });
  const { get } = setup();
  get.mockResolvedValueOnce(sample({ sampledAt: new Date(start - 120000).toISOString() }));
  fireEvent.click(button());
  expect(await screen.findByText('25.0%')).toBeVisible();
  get.mockResolvedValueOnce(sample({ sampledAt: new Date(start - 150000).toISOString() }));
  fireEvent.click(button());
  expect(await screen.findByText('Reading expired. Check usage again.')).toBeVisible();
  expect(screen.queryByText('25.0%')).toBeNull();
});

it('reports unknown CPU without hiding a live memory reading or its availability record', () => {
  const { state, update } = setup();
  const now = Date.now();
  hooks.metrics.mockImplementation((...args: unknown[]) =>
    args[1] === 'memory'
      ? {
          data: {
            serverId: 'srv_one',
            from: new Date(now - 21600000).toISOString(),
            to: new Date(now).toISOString(),
            points: [{ timestamp: new Date(now - 10_000).toISOString(), samples: 1, avg: 128 }],
          },
        }
      : {},
  );
  state.console.stats = sample({ usageAvailable: true, cpuPercent: null });
  update();
  expect(screen.getByText(/CPU usage needs two recent readings/)).toBeInTheDocument();
  expect(screen.getByText(/CPU usage unavailable/)).toBeVisible();
  expect(screen.queryByText('0%')).toBeNull();
  expect(screen.getAllByText('128 B')).toHaveLength(2);
  expect(screen.getByRole('meter', { name: 'Memory' })).toBeVisible();
  expect(screen.getByText(/Observed running in 1 of 48 intervals/)).toBeVisible();
  expect(hooks.chart).toHaveBeenLastCalledWith(
    expect.objectContaining({ metric: 'memory' }),
    undefined,
  );
  state.console.stats = sample({ cpuPercent: 150 });
  update();
  expect(screen.getByText('150%')).toBeVisible();
  expect(screen.queryByText(/CPU usage unavailable/)).toBeNull();
});

it('keeps disk, limits, players and uptime when live CPU, memory and network cannot be measured', () => {
  const { state, update, get } = setup();
  state.console.stats = sample({ usageAvailable: false });
  update();
  expect(screen.getByText(/Uptime is unknown/)).toBeVisible();
  expect(screen.getByText(/Live CPU and memory readings are unavailable/)).toBeInTheDocument();
  expect(screen.queryByText('25.0%')).toBeNull();
  expect(screen.queryByText('128 B')).toBeNull();
  expect(screen.queryByRole('meter', { name: 'Memory' })).toBeNull();
  expect(screen.getAllByText(/Memory usage unavailable. 1.0 KB allocated/)).toHaveLength(2);
  expect(screen.getAllByText('50 B')).toHaveLength(2);
  expect(screen.getByText('15m 00s')).toBeVisible();
  expect(screen.getByText('2')).toBeVisible();
  expect(hooks.chart).toHaveBeenLastCalledWith(
    expect.objectContaining({ emptyHint: expect.stringMatching(/Usage readings are unavailable/) }),
    undefined,
  );
  expect(get).not.toHaveBeenCalled();
  state.console.stats = sample({
    usageAvailable: true,
    cpuPercent: 0,
    memoryBytes: 0,
    diskUsageAvailable: false,
  });
  update();
  expect(screen.getByText('0.0%')).toBeVisible();
  expect(screen.getByRole('meter', { name: 'Memory' })).toHaveAttribute('aria-valuenow', '0');
  expect(screen.queryByText(/Memory usage unavailable/)).toBeNull();
  expect(screen.getAllByText(/Could not measure disk/)).toHaveLength(2);
});
it('treats a partial one-time reading as partial and preserves the configured memory limit', async () => {
  const { state, update, get } = setup();
  state.server.permissions = ['server.view'];
  update();
  get.mockResolvedValueOnce(sample({ usageAvailable: false, memoryLimitBytes: 0 }));
  fireEvent.click(button());
  expect(await screen.findByText(/One-time reading/)).toBeVisible();
  expect(screen.getAllByText(/Memory usage unavailable. 512 MB allocated/)).toHaveLength(2);
  expect(screen.queryByText('25.0%')).toBeNull();
  expect(screen.getByText('2')).toBeVisible();
  expect(get).toHaveBeenCalledTimes(1);
});
