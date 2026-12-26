import { useId } from 'react';
import { Area, AreaChart } from 'recharts';
import { ChartContainer, type ChartConfig } from '@/components/ui/chart';

/**
 * Always charcoal. A tile plots exactly one series, so hue here encodes nothing — and a row
 * of tiles in three unrelated colours reads as a legend the reader keeps trying to decode.
 * Worse, the sage `--chart-3` sat inches from the green `running` dot and diluted the one
 * colour this system actually spends on meaning. `--chart-2..5` stay for the History charts,
 * where several series genuinely share an axis and hue is the only thing separating them.
 */
const SPARK_CONFIG: ChartConfig = { value: { label: 'Recent', color: 'var(--chart-1)' } };

export function StatSparkline({ history }: { history: readonly number[] }) {
  const gradientId = useId().replace(/:/g, '');
  const rows = history.map((point, index) => ({ index, value: point }));

  return (
    <ChartContainer
      aria-hidden
      className="mt-1 aspect-auto h-10 w-full"
      config={SPARK_CONFIG}
      id={`spark-${gradientId}`}
    >
      {/* Recharts 3 adds a keyboard stop by default. Keep this decorative chart
          out of the tab order along with its aria-hidden container. */}
      <AreaChart
        accessibilityLayer={false}
        data={rows}
        margin={{ top: 2, right: 0, bottom: 0, left: 0 }}
      >
        <defs>
          <linearGradient id={`spark-fill-${gradientId}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--color-value)" stopOpacity={0.28} />
            <stop offset="100%" stopColor="var(--color-value)" stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <Area
          connectNulls={false}
          dataKey="value"
          dot={false}
          fill={`url(#spark-fill-${gradientId})`}
          isAnimationActive={false}
          stroke="var(--color-value)"
          strokeWidth={1.5}
          type="monotone"
        />
      </AreaChart>
    </ChartContainer>
  );
}
