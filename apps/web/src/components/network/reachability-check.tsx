import { useState } from 'react';
import { formatAddress, type ServerAllocation } from '@platter/shared';
import { playerPortGuidance } from '@/components/network/port-guidance';
import { Button } from '@/components/ui/button';
import { Field, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import type { ReachabilityResult } from '@/hooks';
import { useReachabilityCheck } from '@/hooks';
import { errorMessage } from '@/lib/api-client.js';
import { cn } from '@/lib/utils';

/** A reply proves only that the API can reach this port. It may even be loopback. */
export type ReachabilityTone = 'success' | 'warning' | 'danger' | 'neutral';

export interface ReachabilityVerdict {
  tone: ReachabilityTone;
  headline: string;
  /** What the probe established, in plain words. */
  body: string;
  /** The next thing to try. Null when there is nothing to do. */
  advice: string | null;
}

/** Shared with the port table so one probe never gets two different readings. */
export function describeReachability(result: ReachabilityResult): ReachabilityVerdict {
  const address = formatAddress(result.host, result.port);

  if (result.reachability === 'lan') {
    return {
      tone: 'success',
      headline: 'Answered from Platter',
      body: `Something answered on ${address} in ${result.latencyMs} ms. ${result.detail}`,
      advice:
        'A reply only confirms access from Platter. It cannot confirm that a player can join.',
    };
  }

  if (result.reachability === 'unreachable') {
    if (result.listening === false) {
      return {
        tone: 'danger',
        headline: 'No reply on this port',
        body: result.detail,
        advice:
          'Start the server. If it is already running, check the console for a port conflict or startup error.',
      };
    }
    return {
      tone: 'danger',
      headline: 'Nothing answered',
      body: `${address} did not accept a connection. ${result.detail}`,
      advice:
        'Check that the server is running and Platter can reach the node. Review the console for startup errors.',
    };
  }

  return {
    tone: 'warning',
    headline: 'Inconclusive',
    body: `${result.detail} ${
      result.protocol === 'udp' ? 'Many UDP servers only reply to game traffic.' : ''
    }`.trim(),
    advice: 'Check the server console to see whether the service started.',
  };
}

const TONE_CLASS: Record<ReachabilityTone, string> = {
  success: 'border-success/25 bg-success-subtle',
  warning: 'border-warning/25 bg-warning-subtle',
  danger: 'border-danger/25 bg-danger-subtle',
  neutral: 'border-separator-strong bg-bg-sunken',
};

export interface ReachabilityCheckProps {
  serverId: string;
  blueprintKey: string;
  allocations: readonly ServerAllocation[];
  className?: string;
}

export function ReachabilityCheck({
  serverId,
  blueprintKey,
  allocations,
  className,
}: ReachabilityCheckProps) {
  // UDP can stay silent until a player connects. Check the TCP
  // signaling listener first, while keeping both choices available.
  const signal =
    blueprintKey === 'minecraft-bedrock'
      ? allocations.find(
          (allocation) => allocation.name === 'signal' && allocation.protocol === 'tcp',
        )
      : undefined;
  const primary = signal ?? allocations.find((allocation) => allocation.primary) ?? allocations[0];
  const [choice, setPortName] = useState<string>();
  const selected = allocations.find((allocation) => allocation.name === choice) ?? primary;
  const portName = selected?.name ?? '';
  const query = useReachabilityCheck(serverId, portName === '' ? undefined : portName);

  const result =
    selected && query.data?.port === selected.hostPort && query.data.protocol === selected.protocol
      ? query.data
      : undefined;
  const verdict = result ? describeReachability(result) : null;

  if (!selected) {
    return (
      <p className={cn('text-subhead text-label-tertiary', className)}>
        This server has no allocated ports yet, so there is nothing to test. One is assigned when
        the container is created.
      </p>
    );
  }

  return (
    <div className={cn('flex min-w-0 flex-col gap-5 wrap-anywhere', className)}>
      <div className="flex flex-wrap items-end gap-3">
        {allocations.length > 1 ? (
          <Field className="w-auto min-w-0 max-w-full">
            <FieldLabel>Port to test</FieldLabel>
            <NativeSelect
              className="max-w-full [&>select]:h-11"
              name="portName"
              onChange={(event) => setPortName(event.target.value)}
              value={portName}
            >
              {allocations.map((allocation) => (
                <NativeSelectOption key={allocation.name} value={allocation.name}>
                  {allocation.name} — {allocation.hostPort}/{allocation.protocol}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        ) : null}

        <Button
          className="h-auto min-h-11 max-w-full rounded-button px-4 py-2 text-subhead font-medium whitespace-normal"
          isLoading={query.isFetching}
          onClick={() => void query.refetch()}
          variant="outline"
        >
          {result ? 'Check again' : 'Run the check'}
        </Button>
      </div>

      <div aria-live="polite" role="status">
        {query.isFetching ? (
          <p className="text-subhead text-label-secondary">Checking the port from Platter…</p>
        ) : query.isError ? (
          <div className={cn('rounded-md border p-4', TONE_CLASS.danger)}>
            <h3 className="font-sans text-subhead font-semibold text-label">
              The check could not run
            </h3>
            <p className="mt-1 text-subhead text-label-secondary">{errorMessage(query.error)}</p>
          </div>
        ) : result && verdict ? (
          <div
            className={cn('flex flex-col gap-2 rounded-md border p-4', TONE_CLASS[verdict.tone])}
          >
            <h3 className="font-sans text-subhead font-semibold text-label">{verdict.headline}</h3>
            <p className="text-subhead leading-normal text-label-secondary">{verdict.body}</p>
            {verdict.advice ? (
              <p className="text-subhead leading-normal text-label-secondary">{verdict.advice}</p>
            ) : null}

            <p className="text-caption text-label-tertiary">
              {result.listening === null
                ? 'Platter could not check the port binding on this node.'
                : result.listening
                  ? 'Platter could not reserve this port on the node.'
                  : 'The operating system allowed a local bind on this port.'}{' '}
              Checked{' '}
              <time dateTime={result.checkedAt} title={new Date(result.checkedAt).toLocaleString()}>
                {new Date(result.checkedAt).toLocaleTimeString()}
              </time>
              .
            </p>
          </div>
        ) : (
          <p className="text-subhead text-label-secondary">
            Run a check from Platter. Some UDP servers only answer game traffic.
          </p>
        )}
      </div>

      <section className="flex max-w-prose flex-col gap-2 text-subhead leading-normal text-label-secondary">
        <h3 className="font-sans text-subhead font-semibold text-label">Player access</h3>
        <p>{playerPortGuidance(selected, allocations, blueprintKey)}</p>
        <p>Keep RCON and private administration ports off the internet.</p>
      </section>
    </div>
  );
}
