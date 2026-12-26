import type React from 'react';
import { lazy, Suspense } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/**
 * One reading, at a glance.
 *
 * The rule this component exists to enforce: **never a bare number with no context.** A tile
 * that says "62%" is a quiz. A tile that says "62% — steady, peaked at 71% in the last hour"
 * is an answer. `detail` is therefore required, and the sparkline is decoration on top of
 * that sentence rather than a substitute for it.
 *
 * The sparkline is `aria-hidden` on purpose. It carries nothing the value and the detail line
 * do not already say, and announcing a twenty-point path to a screen reader is noise.
 */

export type StatTone = 'default' | 'warning' | 'danger';

/**
 * `md` is the monitoring tile — three across, with a sparkline. `sm` is the dashboard's
 * four-across row: the same object, read at a glance rather than watched.
 *
 * The dashboard used to declare its own tile, and the two drifted: 24px Geist **Sans** at
 * weight 500 there against 36px Geist **Mono** at 600 here, one click apart. A reading is one
 * role, so it gets one face, one weight and one alignment; only the size changes with the
 * density.
 */
export type StatTileSize = 'sm' | 'md';

const VALUE_SIZE: Record<StatTileSize, string> = {
  sm: 'text-title-2',
  md: 'text-title-1 @max-[8rem]:text-title-2 @max-[6rem]:text-title-3',
};

const LABEL_SIZE: Record<StatTileSize, string> = {
  sm: 'text-caption',
  md: 'text-subhead',
};

export interface StatTileProps {
  label: string;
  /** Already formatted, with its unit. `null` when there is no reading to show. */
  value: string | null;
  /**
   * Plain-language context under the value: a direction, a peak, a comparison, a limit.
   * Required — a number on its own is the thing this component is designed to prevent.
   */
  detail: React.ReactNode;
  /** Said instead of the value when the reading cannot be taken, with the reason. */
  unavailable?: string | undefined;
  icon?: React.ReactNode;
  /** Oldest first. Two or more points draw a sparkline; fewer draw nothing. */
  history?: readonly number[] | undefined;
  tone?: StatTone;
  size?: StatTileSize;
  isLoading?: boolean;
  className?: string;
}

const TONE_VALUE: Record<StatTone, string> = {
  default: 'text-label',
  warning: 'text-warning',
  danger: 'text-danger',
};

// Dashboard tiles have no history. Only monitoring needs the chart library.
const StatSparkline = lazy(async () => ({
  default: (await import('./stat-sparkline')).StatSparkline,
}));

export function StatTile({
  label,
  value,
  detail,
  unavailable,
  icon,
  history,
  tone = 'default',
  size = 'md',
  isLoading = false,
  className,
}: StatTileProps) {
  // An all-zero series draws a flat rule pinned to the baseline, which reads as a chart axis
  // rather than as data. The value already says "0 B"; a line saying it again is decoration.
  const showSpark =
    !isLoading &&
    !unavailable &&
    history &&
    history.length >= 2 &&
    history.some((point) => point > 0);

  return (
    <div
      className={cn(
        'flex flex-col rounded-md border border-separator-strong bg-surface',
        size === 'sm' ? 'gap-1.5 p-4' : '@container gap-3 p-5 px-[min(1.25rem,10%)]',
        className,
      )}
    >
      <div className="flex items-center gap-2">
        {icon ? (
          <span aria-hidden className="text-label-tertiary [&_svg]:size-4">
            {icon}
          </span>
        ) : null}
        {/* h3, under the h2 every screen that uses this tile puts above it. An h4 there left
            the document outline reading h1 → h2 → h4. */}
        <h3 className={cn('font-medium text-label-secondary', LABEL_SIZE[size])}>{label}</h3>
      </div>

      {isLoading ? (
        <>
          <Skeleton className="h-9 w-24 max-w-full rounded-sm" />
          <Skeleton className="h-4 w-40 max-w-full rounded-sm" />
        </>
      ) : unavailable ? (
        <>
          <p className="text-title-3 font-semibold text-label-tertiary">—</p>
          <p className="text-caption text-label-secondary">{unavailable}</p>
        </>
      ) : (
        <>
          {/*
            Tabular numerals: these tick in place every few seconds, and proportional digits
            make the whole row jitter on each update.
          */}
          <p
            className={cn(
              'font-mono font-semibold leading-none tabular wrap-anywhere',
              VALUE_SIZE[size],
              TONE_VALUE[tone],
            )}
          >
            {value ?? '—'}
          </p>
          <p className="text-caption text-label-secondary">{detail}</p>
        </>
      )}

      {showSpark ? (
        <Suspense fallback={<div aria-hidden className="mt-1 h-10 w-full" />}>
          <StatSparkline history={history} />
        </Suspense>
      ) : null}
    </div>
  );
}

/**
 * The sentence under a value: which way it moved and by how much, in words.
 *
 * Deliberately blunt about "no earlier reading" rather than showing a confident 0% change,
 * which is what a naive delta does on a server that started a minute ago.
 */
export function describeDelta(
  history: readonly number[] | undefined,
  format: (value: number) => string,
): string {
  if (!history || history.length < 2) return 'No earlier reading to compare with yet.';

  const latest = history[history.length - 1];
  const earliest = history[0];
  if (latest === undefined || earliest === undefined) {
    return 'No earlier reading to compare with yet.';
  }

  const change = latest - earliest;
  const magnitude = Math.abs(change);
  const scale = Math.max(Math.abs(earliest), 1e-9);

  // Under 2% of where it started is noise, not a trend, and calling it a rise is a lie.
  if (magnitude / scale < 0.02) return `Steady, peaked at ${format(Math.max(...history))}.`;

  return `${change > 0 ? 'Up' : 'Down'} ${format(magnitude)} since the start of this window.`;
}
