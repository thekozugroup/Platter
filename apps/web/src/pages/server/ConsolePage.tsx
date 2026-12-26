import { useEffect } from 'react';
import { formatBytes, formatDuration, formatPercent } from '@platter/shared';
import { ConsoleInput } from '@/components/console/console-input';
import { LogCheck } from '@/components/console/log-check';
import { ConsoleView } from '@/components/console/console-view';
import { PageBody } from '@/components/layout/page-header';
import { toast } from '@/components/ui/toast';
import { useServerScope } from './ServerLayout';
import { cn } from '@/lib/utils';

/**
 * The console tab.
 *
 * It owns no connection of its own — the socket lives in `ServerLayout` so every tab shares
 * one. The optional log check requests a snapshot independently of this live connection.
 */

const CONNECTION_COPY: Record<
  string,
  {
    label: string;
    /**
     * Only for states a reader has to do something about. "Live" needs no gloss; a dropped
     * socket does, because it says whether anything was lost and whether to reload.
     */
    detail?: string;
    tone: 'quiet' | 'warning' | 'danger';
  }
> = {
  connecting: {
    label: 'Connecting',
    tone: 'quiet',
  },
  authenticating: {
    label: 'Authenticating',
    tone: 'quiet',
  },
  open: {
    label: 'Live',
    tone: 'quiet',
  },
  reconnecting: {
    label: 'Reconnecting',
    detail: 'Retrying automatically. Only recent output can be recovered.',
    tone: 'warning',
  },
  closed: {
    label: 'Disconnected',
    detail: 'The console is closed. Reload the page to open it again.',
    tone: 'danger',
  },
};

export function ConsolePage() {
  const { server, blueprint, console: live, status } = useServerScope();
  const { notice, dismissNotice } = live;

  /*
   * Socket-level problems ("too many open consoles", "the console did not respond") are not
   * page state — they are events, and they are as relevant on the Files tab as here. A toast
   * says them once and gets out of the way, rather than pinning a banner that survives the
   * condition that caused it.
   */
  useEffect(() => {
    if (!notice) return;
    toast.create({ title: 'Console', description: notice, type: 'warning' });
    dismissNotice();
  }, [notice, dismissNotice]);

  if (!server.permissions.includes('console.read')) {
    return (
      <PageBody>
        <p className="max-w-prose text-subhead text-label-secondary" role="status">
          You need permission to read this server’s console. Ask the server owner for access.
        </p>
      </PageBody>
    );
  }

  const connection = CONNECTION_COPY[live.connectionState] ?? CONNECTION_COPY.closed;
  const stats =
    server.permissions.includes('server.view') &&
    live.connectionState === 'open' &&
    status === 'running' &&
    live.stats?.serverId === server.id &&
    live.stats.status === status
      ? live.stats
      : null;
  const usageMissing = stats?.usageAvailable === false;
  const memoryLimit =
    stats?.memoryLimitBytes || (usageMissing ? server.limits.memoryMb * 1024 * 1024 : 0);

  return (
    <PageBody className="flex min-h-0 flex-1 flex-col gap-4" fullWidth>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 wrap-anywhere sm:justify-start">
        <p
          aria-live="polite"
          className="flex min-w-0 items-center gap-2 text-caption text-label-secondary"
          role="status"
        >
          <span
            aria-hidden
            className={cn(
              'size-2 shrink-0 rounded-full',
              connection?.tone === 'danger'
                ? 'bg-danger-dot'
                : connection?.tone === 'warning'
                  ? 'bg-warning-dot status-pulse'
                  : live.connectionState === 'open'
                    ? 'bg-success-dot status-pulse'
                    : 'bg-neutral-status',
            )}
          />
          <span className="font-medium text-label-secondary">{connection?.label}</span>
          {usageMissing ? (
            <span className="sr-only">CPU and memory readings unavailable.</span>
          ) : stats?.cpuPercent === null ? (
            <span className="sr-only">CPU reading unavailable.</span>
          ) : null}
          {connection?.detail ? (
            <span className="hidden sm:inline">{connection.detail}</span>
          ) : null}
        </p>

        <LogCheck
          serverId={server.id}
          context={JSON.stringify([
            status,
            server.containerId,
            server.startedAt,
            live.lastExitCode ?? server.lastExitCode,
          ])}
        />
        {/*
          The live numbers, paired in text with the console rather than left to a chart on
          another tab. Tabular figures so a ticking percentage does not jitter the row.
        */}
        {stats ? (
          <dl className="tabular flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 font-mono text-caption text-label-secondary sm:ms-auto">
            <div className="flex min-w-0 flex-wrap gap-x-1.5">
              <dt>CPU</dt>
              <dd className="text-label-secondary">
                {usageMissing || stats.cpuPercent === null
                  ? 'Unavailable'
                  : formatPercent(stats.cpuPercent)}
              </dd>
            </div>
            <div className="flex min-w-0 flex-wrap gap-x-1.5">
              <dt>Memory</dt>
              <dd className="text-label-secondary">
                {usageMissing ? 'Unavailable' : formatBytes(stats.memoryBytes)}
                {memoryLimit > 0
                  ? usageMissing
                    ? ` · ${formatBytes(memoryLimit)} allocated`
                    : ` / ${formatBytes(memoryLimit)}`
                  : null}
              </dd>
            </div>
            <div className="flex min-w-0 flex-wrap gap-x-1.5">
              <dt>Uptime</dt>
              <dd className="text-label-secondary">{formatDuration(stats.uptimeSeconds)}</dd>
            </div>
            {stats.playersOnline !== null ? (
              <div className="flex min-w-0 flex-wrap gap-x-1.5">
                <dt>Players</dt>
                <dd className="text-label-secondary">
                  {stats.playersOnline}
                  {stats.playersMax !== null ? ` / ${stats.playersMax}` : null}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </div>

      <ConsoleView
        /* `svh`, not `vh`: on a phone `vh` measures the viewport with the browser chrome
           hidden, so the panel is taller than what is actually on screen and the command
           input lands under the address bar. */
        className="h-[clamp(18rem,56svh,44rem)]"
        connectionState={live.connectionState}
        lines={live.lines}
        received={live.received}
        historyGap={live.historyGap}
        onClear={live.clear}
        serverName={server.name}
      />

      {blueprint?.features.console === false ? (
        <p className="max-w-prose text-subhead text-label-secondary">
          This server image provides logs only. It cannot accept commands through the console.
        </p>
      ) : (
        <ConsoleInput
          canWrite={live.canWrite}
          connectionState={live.connectionState}
          onSubmit={live.sendCommand}
          serverId={server.id}
          serverName={server.name}
          serverStatus={status}
        />
      )}
    </PageBody>
  );
}
