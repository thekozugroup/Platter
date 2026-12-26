import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api-client';
import type { ConnectionState } from '@/lib/console-socket';
import { queryKeys } from '@/lib/query';
import {
  formatBytes,
  formatCpu,
  formatDuration,
  formatPercent,
  formatRelativeTime,
  type ServerStats,
  type ServerStatus,
} from '@platter/shared';
import { Clock } from 'pixelarticons/react/Clock.js';
import { Cpu } from 'pixelarticons/react/Cpu.js';
import { Database } from 'pixelarticons/react/Database.js';
import { MemoryStick } from 'pixelarticons/react/MemoryStick.js';
import { SpeedFast } from 'pixelarticons/react/SpeedFast.js';
import { Users } from 'pixelarticons/react/Users.js';
import { PageBody } from '@/components/layout/page-header';
import { LiveMeter } from '@/components/monitoring/live-meter';
import {
  RANGE_MS,
  ResourceChart,
  describeRange,
  type ChartMetric,
  type ChartRange,
} from '@/components/monitoring/resource-chart';
import { StatTile, describeDelta } from '@/components/monitoring/stat-tile';
import { UptimeStrip, buildUptimeBuckets } from '@/components/monitoring/uptime-strip';
import { useMetricSeries, type MetricSeries } from '@/hooks/use-metrics.js';
import {
  useServerHealth,
  type HealthUnavailableReason,
  type ServerHealth,
} from '@/hooks/use-players.js';
import { SECTION_HEADING, useServerScope } from '@/pages/server/ServerLayout';

/**
 * Monitoring: what this server is doing now, and what it has been doing.
 *
 * The page is built around one promise from the design contract — **a chart is never the only
 * representation of its data**. Every reading appears as a number with a unit and a sentence
 * of context before it appears as a shape, so the page is fully usable by a screen reader, in
 * greyscale, and by someone who simply wants to know whether the memory is about to run out.
 *
 * There is no `PageHeader` and no status pill: `ServerLayout` owns the server's name, status,
 * power controls and tabs, and repeating any of that here would read as a bug. Live usage
 * comes from that layout's socket. Without a live feed a viewer can request one snapshot.
 */

const MONITORING_HEADING = `${SECTION_HEADING} @max-[8.5rem]:text-title-3`;
const MB = 1024 * 1024;

const NOT_REPORTING_TPS =
  'This server is not reporting a tick rate. Turn RCON on in Settings and restart it.';
const NOT_RUNNING = 'Available once the server is running.';

const HEALTH_UNAVAILABLE: Record<HealthUnavailableReason, string> = {
  unsupported: 'This game does not report a tick rate.',
  unreadable: 'The server did not answer the tick query.',
  unconfigured: NOT_REPORTING_TPS,
  offline: NOT_RUNNING,
};

/**
 * Why the tile is empty, in a sentence that cannot contradict the status pill above it.
 *
 * The API collapses every RCON problem it cannot name into `offline`, so taking that reason
 * at face value tells a server that is visibly running to start itself. The live status is
 * the tiebreak: if it is up, the problem is RCON, not power.
 */
function tickRateUnavailable(health: ServerHealth | undefined, isRunning: boolean): string {
  const reason = health?.unavailable;
  if (reason && reason !== 'offline') return HEALTH_UNAVAILABLE[reason] ?? NOT_REPORTING_TPS;
  return isRunning ? HEALTH_UNAVAILABLE.unreadable : NOT_RUNNING;
}

/** Sample values out of a series response, oldest first, for a sparkline. */
function historyOf(response: MetricSeries | undefined): number[] {
  return (response?.points ?? []).map((point) => point.avg);
}

// Allow four missed five-second samples. Expire even if the socket stays open
// but quiet, and recheck on waking a tab where timers may have been suspended.
const SAMPLE_TTL = 20_000;
function useRecent(at: number, ttl: number) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const age = Date.now() - at;
  const recent = age >= -ttl && age < ttl;
  useEffect(() => {
    if (!recent) return;
    const timeout = window.setTimeout(tick, Math.max(0, at + ttl - Date.now()));
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [at, recent, ttl]);
  return recent;
}

const HistoryChart = memo(ResourceChart);

export function MonitoringPage() {
  const { server, status, console: stream } = useServerScope();
  if (!server.permissions.includes('server.view')) {
    return (
      <PageBody>
        <p role="status">You do not have access to this server’s readings.</p>
      </PageBody>
    );
  }
  return (
    <MonitoringView
      key={server.id}
      serverId={server.id}
      status={status}
      startedAt={server.startedAt}
      lastCrashAt={server.lastCrashAt}
      limits={server.limits}
      canStream={server.permissions.includes('console.read')}
      connection={stream.connectionState}
      reading={stream.stats}
    />
  );
}

// The layout also receives every console log batch. Only actual readings,
// lifecycle events and history updates should redraw the monitoring charts.
const MonitoringView = memo(function MonitoringView({
  serverId,
  status,
  startedAt,
  lastCrashAt,
  limits,
  canStream,
  connection,
  reading,
}: {
  serverId: string;
  status: ServerStatus;
  startedAt: string | null;
  lastCrashAt: string | null;
  limits: { cpuCores: number; memoryMb: number; diskMb: number };
  canStream: boolean;
  connection: ConnectionState;
  reading: ServerStats | null;
}) {
  const [metric, setMetric] = useState<ChartMetric>('memory');
  const [range, setRange] = useState<ChartRange>('6h');
  const isRunning = status === 'running';
  const refetchInterval = isRunning ? 30_000 : (false as const);
  const cpuHour = useMetricSeries(serverId, 'cpu', { range: '1h', refetchInterval });

  // For a preset range the API sets 'to' from its unrounded wall clock
  // just before reading the series. React Query dates that same response
  // locally on receipt. Their difference includes the query + return trip,
  // but remains anchored to that response even while reading from cache.
  // Never infer clock skew from when an old stats sample reached this tab.
  const to = Date.parse(cpuHour.data?.to ?? '');
  const offset =
    cpuHour.data?.serverId === serverId && cpuHour.dataUpdatedAt > 0 && Number.isFinite(to)
      ? cpuHour.dataUpdatedAt - to
      : 0;
  const localTime = (stamp: string | undefined) => Date.parse(stamp ?? '') + offset;
  const current = reading?.serverId === serverId && reading.status === status ? reading : null;
  const fresh = useRecent(localTime(current?.sampledAt), SAMPLE_TTL);
  const live = canStream && connection === 'open' && fresh ? current : null;
  const client = useQueryClient();
  // A new live stream or a changed lifecycle retires the snapshot observer.
  // Consuming the abort signal also cancels an outstanding one-off request.
  const snapshot = useQuery({
    queryKey: [...queryKeys.servers.stats(serverId), 'snapshot', status, Boolean(live)],
    queryFn: async ({ signal }) => {
      const result = await api.get<ServerStats>(`/servers/${serverId}/stats`, { signal });
      if (result.serverId !== serverId || result.status !== status) {
        if (!signal.aborted)
          void client.invalidateQueries({
            queryKey: queryKeys.servers.detail(serverId),
            exact: true,
          });
        throw new Error('Server status changed.');
      }
      return result;
    },
    enabled: false,
    retry: false,
    gcTime: 0,
  });
  const recentSnapshot = useRecent(localTime(snapshot.data?.sampledAt), SAMPLE_TTL);
  const sample = live ?? (recentSnapshot && !snapshot.isError ? snapshot.data : null);
  const stats = isRunning ? sample : null;
  const usage = stats?.usageAvailable === false ? null : stats;
  const cpuPercent = usage?.cpuPercent ?? null;
  const heading = useRef<HTMLHeadingElement>(null);
  const recover = useCallback((button: HTMLButtonElement | null) => {
    if (button)
      return () => {
        if (document.activeElement === button) heading.current?.focus({ preventScroll: true });
      };
  }, []);
  const unavailable = isRunning ? 'Waiting for a current reading.' : NOT_RUNNING;
  const feed = !canStream
    ? 'Live readings need console access.'
    : connection === 'reconnecting' || connection === 'closed'
      ? 'Live readings disconnected.'
      : current && !fresh
        ? 'Live readings paused.'
        : 'Waiting for the first sample.';
  const notice = live
    ? stats?.usageAvailable === false
      ? 'Live CPU and memory readings are unavailable.'
      : stats?.cpuPercent === null
        ? 'Memory readings are available. CPU usage needs two recent readings.'
        : 'Live readings are available.'
    : snapshot.isFetching
      ? 'Checking usage…'
      : snapshot.isError
        ? 'Could not read usage. Check your connection or access and try again.'
        : sample
          ? 'One-time reading. Live updates are unavailable.'
          : snapshot.data
            ? 'Reading expired. Check usage again.'
            : feed;

  const health = useServerHealth(serverId, { refetchInterval: isRunning ? 15_000 : false });

  const healthFresh = useRecent(health.dataUpdatedAt, 45_000);
  const healthData =
    isRunning &&
    !health.isError &&
    healthFresh &&
    (!startedAt || health.dataUpdatedAt >= localTime(startedAt))
      ? health.data
      : undefined;
  const tps = healthData?.tps;
  const tickHint = !isRunning
    ? NOT_RUNNING
    : health.isError
      ? 'Could not read the tick rate. Platter will try again.'
      : !healthData
        ? 'Waiting for a current tick reading.'
        : tickRateUnavailable(healthData, isRunning);

  // The sparklines all read the last hour, which is what "recently" means on this page.
  const memoryHour = useMetricSeries(serverId, 'memory', { range: '1h', refetchInterval });
  const diskHour = useMetricSeries(serverId, 'disk', {
    range: '1h',
    refetchInterval: refetchInterval || 60_000,
  });
  const playersHour = useMetricSeries(serverId, 'players', { range: '1h', refetchInterval });

  // Running containers can provide memory before a second CPU sample.
  // The initial history chart and availability strip share this query.
  const memoryRange = useMetricSeries(serverId, 'memory', { range, refetchInterval });

  const uptimeBuckets = useMemo(() => {
    const to = memoryRange.data ? Date.parse(memoryRange.data.to) : Date.now();
    const from = memoryRange.data ? Date.parse(memoryRange.data.from) : to - RANGE_MS[range];
    return buildUptimeBuckets({
      timestamps: (memoryRange.data?.points ?? [])
        .filter((point) => point.samples > 0)
        .map((point) => Date.parse(point.timestamp)),
      from,
      to,
      segments: 48,
      crashedAt: lastCrashAt ? Date.parse(lastCrashAt) : null,
    });
  }, [memoryRange.data, range, lastCrashAt]);

  const memoryLimitBytes = stats?.memoryLimitBytes || limits.memoryMb * MB;
  const cpuNotice = stats
    ? `CPU usage unavailable. ${formatCpu(limits.cpuCores)} allocated.`
    : unavailable;
  const memoryNotice = stats
    ? `Memory usage unavailable. ${formatBytes(memoryLimitBytes)} allocated.`
    : unavailable;
  const diskLimitBytes = limits.diskMb * MB;
  const diskPending = diskHour.isPending && !sample;
  const diskFailed = sample?.diskUsageAvailable === false || (!sample && diskHour.isError);
  const previous = !sample && !diskFailed ? diskHour.data?.points.at(-1) : undefined;
  const diskBytes = diskFailed ? null : (sample?.diskBytes ?? previous?.avg ?? null);
  const diskUnavailable = diskFailed
    ? 'Could not measure disk usage. Platter will try again.'
    : diskBytes === null
      ? 'Disk usage has not been measured yet.'
      : undefined;
  const diskAge = previous ? `Last measured ${formatRelativeTime(previous.timestamp)}. ` : '';

  const offlineNote = isRunning
    ? null
    : 'Platter can measure disk usage while the server is stopped. Other live readings resume when it starts.';

  return (
    <PageBody>
      <div className="@container flex flex-col gap-12 lg:gap-16">
        {/* ---------------------------------------------------------------- Right now */}
        <section aria-labelledby="monitoring-now" className="flex flex-col gap-5">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 ref={heading} tabIndex={-1} className={MONITORING_HEADING} id="monitoring-now">
              Right now
            </h2>
            {sample ? (
              <p className="text-caption text-label-tertiary">
                Sampled{' '}
                <time className="inline-block" dateTime={sample.sampledAt}>
                  {new Date(sample.sampledAt).toLocaleTimeString()}
                </time>
              </p>
            ) : null}
          </div>
          <div className={live ? 'sr-only' : 'flex flex-wrap items-center justify-between gap-3'}>
            <p role="status" className="text-caption text-label-secondary">
              {notice}
            </p>
            {!live ? (
              <Button
                ref={recover}
                variant="outline"
                className="min-h-11 h-auto max-w-full whitespace-normal"
                isLoading={snapshot.isFetching}
                onClick={() => {
                  if (!snapshot.isFetching) void snapshot.refetch({ cancelRefetch: false });
                }}
              >
                Check usage
              </Button>
            ) : null}
          </div>

          {offlineNote ? (
            <p className="rounded-md border border-separator-strong bg-bg-sunken px-4 py-3 text-subhead text-label-secondary">
              {offlineNote}
            </p>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <StatTile
              detail={`${formatCpu(limits.cpuCores)} allocated. ${describeDelta(historyOf(cpuHour.data), (value) => formatPercent(value))}`}
              history={historyOf(cpuHour.data)}
              icon={<Cpu />}
              label="CPU"
              unavailable={cpuPercent === null ? cpuNotice : undefined}
              value={cpuPercent === null ? null : formatPercent(cpuPercent)}
            />

            <StatTile
              detail={
                usage
                  ? `${Math.round((usage.memoryBytes / memoryLimitBytes) * 100)}% of the ${formatBytes(memoryLimitBytes)} allocated to this server.`
                  : `${formatBytes(memoryLimitBytes)} is allocated to this server.`
              }
              history={historyOf(memoryHour.data)}
              icon={<MemoryStick />}
              label="Memory"
              {...(usage ? {} : { unavailable: memoryNotice })}
              value={usage ? formatBytes(usage.memoryBytes) : null}
            />

            <StatTile
              detail={
                diskBytes === null
                  ? `${formatBytes(diskLimitBytes)} is allowed for this server.`
                  : `${diskAge}${Math.round((diskBytes / diskLimitBytes) * 100)}% of the ${formatBytes(diskLimitBytes)} this server may use.`
              }
              history={historyOf(diskHour.data)}
              icon={<Database />}
              isLoading={diskPending}
              label="Disk"
              unavailable={diskUnavailable}
              value={diskBytes === null ? null : formatBytes(diskBytes)}
            />

            <StatTile
              detail={
                stats?.playersMax
                  ? `Out of ${stats.playersMax} slots.`
                  : 'Players connected to the server.'
              }
              history={historyOf(playersHour.data)}
              icon={<Users />}
              label="Players"
              {...(stats?.playersOnline === null || stats?.playersOnline === undefined
                ? {
                    unavailable: stats ? 'The server did not report a player count.' : unavailable,
                  }
                : {})}
              value={
                stats?.playersOnline === null || stats?.playersOnline === undefined
                  ? null
                  : String(stats.playersOnline)
              }
            />

            <StatTile
              detail={
                tps
                  ? `20 is a healthy tick rate.${tps.estimated ? ' Estimated from the console rather than read directly.' : ''}`
                  : 'Ticks the server manages per second.'
              }
              icon={<SpeedFast />}
              isLoading={isRunning && health.isPending}
              label="Ticks per second"
              tone={tps && tps.oneMinute < 15 ? 'warning' : 'default'}
              {...(tps ? {} : { unavailable: tickHint })}
              value={tps ? tps.oneMinute.toFixed(1) : null}
            />

            <StatTile
              detail="Since the container last started."
              icon={<Clock />}
              label="Uptime"
              {...(stats ? {} : { unavailable })}
              value={stats ? formatDuration(stats.uptimeSeconds) : null}
            />
          </div>
        </section>

        {/* ------------------------------------------------------------------- History */}
        <section aria-labelledby="monitoring-history" className="flex flex-col gap-5">
          <h2 className={MONITORING_HEADING} id="monitoring-history">
            History
          </h2>
          <HistoryChart
            {...(metric === 'disk'
              ? {
                  emptyHint:
                    'Platter checks server files every minute, even while the server is stopped.',
                }
              : stats?.usageAvailable === false && ['cpu', 'memory', 'network'].includes(metric)
                ? {
                    emptyHint:
                      'Usage readings are unavailable. History resumes when Platter can measure this server.',
                  }
                : metric === 'cpu' && usage?.cpuPercent === null
                  ? { emptyHint: 'CPU history needs two readings from the same running container.' }
                  : startedAt === null
                    ? {
                        emptyHint:
                          'This server has not started yet. History begins the first time it runs.',
                      }
                    : {})}
            live={isRunning || metric === 'disk'}
            metric={metric}
            onMetricChange={setMetric}
            onRangeChange={setRange}
            range={range}
            serverId={serverId}
          />
        </section>

        {/* -------------------------------------------------------------------- Limits */}
        <section aria-labelledby="monitoring-limits" className="flex flex-col gap-5">
          <h2 className={MONITORING_HEADING} id="monitoring-limits">
            Limits
          </h2>
          <div className="grid grid-cols-1 gap-8 rounded-md border border-separator-strong bg-surface p-6 px-[min(1.5rem,10%)] sm:grid-cols-2">
            <LiveMeter
              description="The kernel kills the container if it goes past this. Raise it in Settings."
              format={(value) => formatBytes(value)}
              label="Memory"
              limit={memoryLimitBytes}
              {...(usage ? {} : { unavailable: memoryNotice })}
              value={usage?.memoryBytes ?? 0}
            />
            <LiveMeter
              description={`${diskAge}This measures the server’s data directory. Backup archives are stored separately.`}
              format={(value) => formatBytes(value)}
              isLoading={diskPending}
              label="Disk"
              limit={diskLimitBytes}
              unavailable={diskUnavailable}
              value={diskBytes ?? 0}
            />
          </div>
        </section>

        {/* -------------------------------------------------------------- Availability */}
        <section aria-labelledby="monitoring-uptime" className="flex flex-col gap-5">
          <h2 className={MONITORING_HEADING} id="monitoring-uptime">
            Availability
          </h2>
          {memoryRange.isError ? (
            <p className="text-subhead text-label-secondary">
              Could not read memory history for this range.
            </p>
          ) : (
            <UptimeStrip
              buckets={uptimeBuckets}
              isLoading={memoryRange.isPending}
              rangeLabel={describeRange(range)}
            />
          )}
          <p className="text-caption text-label-tertiary">
            Based on memory samples in the selected range. Gaps can mean the server was stopped or
            usage readings were unavailable.
          </p>
        </section>
      </div>
    </PageBody>
  );
});
