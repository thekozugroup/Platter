import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createQueryClient } from '@/lib/query.js';
import { NodesPage } from '@/pages/admin/NodesPage';
import { MonitoringPage } from '@/pages/server/MonitoringPage';

const fixture = vi.hoisted(() => ({
  sample: vi.fn(),
  history: vi.fn(),
  capacity: vi.fn(),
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
  useTestNode: () => ({}),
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
