import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { StatTile } from '@/components/monitoring/stat-tile';

const { loadCharts, chart } = vi.hoisted(() => ({
  loadCharts: vi.fn(),
  chart: vi.fn((_props: unknown) => null),
}));

// Track loading the module itself. Checking for an empty chart alone misses eager imports.
vi.mock('recharts', () => {
  loadCharts();
  return {
    Area: () => null,
    AreaChart: chart,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
    Legend: () => null,
    Tooltip: () => null,
  };
});

it('keeps charts off the dashboard until there is a sparkline to draw', async () => {
  const reading = { label: 'CPU', value: '15%', detail: 'Up by 5%' };
  const history = [10, 15];
  const { rerender, container } = render(<StatTile {...reading} size="sm" />);
  expect(screen.getByText('15%')).toBeVisible();
  rerender(<StatTile {...reading} history={[15]} />);
  rerender(<StatTile {...reading} history={[0, 0]} />);
  rerender(<StatTile {...reading} history={history} isLoading />);
  rerender(<StatTile {...reading} history={history} unavailable="Offline" />);
  expect(loadCharts).not.toHaveBeenCalled();

  rerender(<StatTile {...reading} history={history} />);
  expect(screen.getByText('Up by 5%')).toBeVisible();
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(loadCharts).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-chart]')).toHaveAttribute('aria-hidden', 'true');
  expect(chart.mock.calls[0]?.[0]).toMatchObject({
    accessibilityLayer: false,
    data: [
      { index: 0, value: 10 },
      { index: 1, value: 15 },
    ],
  });
});
