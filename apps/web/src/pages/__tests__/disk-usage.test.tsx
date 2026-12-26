import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createQueryClient } from '@/lib/query.js';
import { NodesPage } from '@/pages/admin/NodesPage';
import { MonitoringPage } from '@/pages/server/MonitoringPage';

const fixture = vi.hoisted(() => ({
  sample: vi.fn(),
  history: vi.fn(),
  capacity: vi.fn(),
  test: vi.fn(),
}));
vi.mock('@/pages/server/ServerLayout', () => ({
  SECTION_HEADING: '',
  useServerScope: () => ({
    server: {
      id: 'srv_offline',
      permissions: ['server.view', 'console.read'],
      limits: { diskMb: 1024, memoryMb: 1024, cpuCores: 1 },
      startedAt: null,
      lastCrashAt: null,
    },
    status: 'offline',
    console: {
      stats: fixture.sample()
        ? {
            serverId: 'srv_offline',
            status: 'offline',
            sampledAt: new Date().toISOString(),
            ...fixture.sample(),
          }
        : null,
      connectionState: 'open',
    },
  }),
}));
vi.mock('@/hooks/use-players.js', () => ({ useServerHealth: () => ({}) }));
vi.mock('@/hooks/use-metrics.js', () => ({
  useMetricSeries: (_id: string, metric: string) => (metric === 'disk' ? fixture.history() : {}),
}));
vi.mock('@/components/monitoring/resource-chart', () => ({
  RANGE_MS: { '6h': 21_600_000 },
  describeRange: () => '6 hours',
  ResourceChart: () => null,
}));
vi.mock('@/hooks', () => ({
  useNodes: () => ({
    isSuccess: true,
    data: {
      data: [
        {
          id: 'nod_test',
          name: 'Test',
          driver: 'mock',
          status: 'online',
          serverCount: 2,
          createdAt: new Date().toISOString(),
        },
      ],
    },
  }),
  useNodeCapacity: () => ({ data: fixture.capacity() }),
  useTestNode: () => ({ mutate: fixture.test }),
  useCreateNode: () => ({}),
  useUpdateNode: () => ({}),
  useDeleteNode: () => ({}),
}));

it('distinguishes a failed live scan from an empty disk and marks historical readings', () => {
  fixture.history.mockReturnValue({
    data: { points: [{ avg: 999, timestamp: new Date().toISOString() }] },
  });
  fixture.sample.mockReturnValue({ diskUsageAvailable: false, diskBytes: 0 });
  const client = createQueryClient();
  const { rerender } = render(<MonitoringPage />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  expect(screen.getAllByText(/could not measure disk usage/i)).toHaveLength(2);
  expect(screen.queryByRole('meter', { name: 'Disk' })).toBeNull();
  expect(screen.queryByText('0 B')).toBeNull();
  expect(screen.queryByText('999 B')).toBeNull();

  fixture.sample.mockReturnValue({
    diskUsageAvailable: true,
    diskBytes: 0,
    sampledAt: new Date().toISOString(),
  });
  rerender(<MonitoringPage />);
  expect(screen.getByRole('meter', { name: 'Disk' })).toHaveAttribute('aria-valuenow', '0');
  expect(screen.getByText(/measure disk usage while the server is stopped/i)).toBeVisible();

  fixture.sample.mockReturnValue(null);
  rerender(<MonitoringPage />);
  expect(screen.getByRole('meter', { name: 'Disk' })).toHaveAttribute('aria-valuenow', '999');
  expect(screen.getAllByText(/last measured/i)).toHaveLength(2);

  fixture.history.mockReturnValue({ data: { points: [] } });
  rerender(<MonitoringPage />);
  expect(screen.getAllByText(/not been measured yet/i)).toHaveLength(2);
  expect(screen.queryByRole('meter', { name: 'Disk' })).toBeNull();
});

it('keeps allocation visible without displaying a partial disk total as usage', () => {
  const partial = {
    diskUsageAvailable: false,
    diskAllocatedMb: 100,
    diskTotalMb: 1024,
    diskUsedMb: 7,
  };
  fixture.capacity.mockReturnValue(partial);
  const client = createQueryClient();
  const page = () => (
    <QueryClientProvider client={client}>
      <NodesPage />
    </QueryClientProvider>
  );
  const { rerender } = render(page());
  expect(screen.getByText(/could not measure all servers.*allocated/i)).toBeVisible();
  expect(screen.queryByRole('meter', { name: 'Disk' })).toBeNull();
  fixture.capacity.mockReturnValue({ ...partial, diskUsageAvailable: true });
  rerender(page());
  expect(screen.getByRole('meter', { name: 'Disk' })).toHaveAttribute(
    'aria-valuetext',
    expect.stringContaining('used'),
  );
});

it('keeps allocations and disk when the node memory sample is incomplete', () => {
  const partial = {
    usageAvailable: false,
    memoryAllocatedMb: 4096,
    memoryTotalMb: 8192,
    memoryUsedMb: 128,
    diskAllocatedMb: 100,
    diskTotalMb: 1024,
    diskUsedMb: 7,
    containersRunningAvailable: false,
    containersRunning: 0,
  };
  fixture.capacity.mockReturnValue(partial);
  const client = createQueryClient();
  const page = () => (
    <QueryClientProvider client={client}>
      <NodesPage />
    </QueryClientProvider>
  );
  const { rerender } = render(page());
  expect(screen.getByText(/Memory usage unavailable. 4.0 GB allocated of 8.0 GB/)).toBeVisible();
  expect(screen.queryByRole('meter', { name: 'Memory' })).toBeNull();
  expect(screen.queryByText(/128 MB|0 containers running/)).toBeNull();
  expect(screen.getByRole('meter', { name: 'Disk' })).toBeVisible();
  fixture.capacity.mockReturnValue({ ...partial, usageAvailable: undefined, memoryUsedMb: 0 });
  rerender(page());
  expect(screen.getByRole('meter', { name: 'Memory' })).toBeVisible();
});

it('distinguishes unavailable cgroups from unsupported individual resource controls', () => {
  const client = createQueryClient();
  const page = () => (
    <QueryClientProvider client={client}>
      <NodesPage />
    </QueryClientProvider>
  );
  fixture.capacity.mockReturnValue({
    resourceWarnings: ['cgroups_disabled'],
    usageAvailable: false,
  });
  const { rerender } = render(page());
  expect(screen.getByText('Docker has no active cgroup driver')).toBeVisible();
  expect(screen.getByText(/Docker can report host totals/)).toBeVisible();
  for (const [warnings, label] of [
    [['memory_limit_unsupported'], 'memory limits'],
    [['cpu_quota_unsupported'], 'CPU quotas'],
    [['memory_limit_unsupported', 'cpu_quota_unsupported'], 'CPU quotas and memory limits'],
  ] as const) {
    fixture.capacity.mockReturnValue({ resourceWarnings: warnings });
    rerender(page());
    expect(screen.getByText('Docker cannot enforce ' + label)).toBeVisible();
    expect(screen.queryByText(/report host totals/)).toBeNull();
  }
  fixture.capacity.mockReturnValue({ resourceWarnings: [] });
  rerender(page());
  expect(screen.queryByText(/Docker cannot enforce/)).toBeNull();
  fixture.test.mockImplementation((_input, { onSuccess }) =>
    onSuccess({
      reachable: true,
      testedAt: new Date().toISOString(),
      latencyMs: 11,
      driverVersion: '29.9.2',
      containersRunning: null,
      memoryTotalMb: null,
      cpuCores: null,
      resourceWarnings: ['cgroups_disabled'],
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
  expect(screen.getByText(/Reachable · tested/)).toBeVisible();
  expect(screen.getByText(/Docker can report host totals/)).toBeVisible();
  expect(screen.queryByText(/0 containers running/)).toBeNull();
});
