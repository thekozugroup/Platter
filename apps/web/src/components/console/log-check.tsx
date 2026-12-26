import { memo, useId, useLayoutEffect, useRef, useState } from 'react';
import { formatCount, serverDiagnosticsSchema, type ServerDiagnostics } from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';
import { api, ApiError } from '@/lib/api-client';

type Result = 'pending' | 'cancelled' | { error: string } | ServerDiagnostics;

function problem(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401:
        return 'Your session may have expired. Reload the page to sign in again.';
      case 403:
        return 'Console access is unavailable. Check your permissions with the server owner.';
      case 404:
      case 409:
        return 'The server or container changed. Check again when the server settles.';
      case 429:
        return 'Too many log checks. Wait a minute before trying again.';
    }
  }
  return 'Could not check recent logs. Check your connection and try again.';
}

function summary(report: ServerDiagnostics) {
  const count = report.findings.length;
  switch (report.state) {
    case 'no_container':
      return 'No game container is recorded for this server.';
    case 'unavailable':
      return 'Recent logs are unavailable. Try again or ask the node administrator.';
    case 'empty':
      return 'The container returned no recent log lines.';
    case 'available':
      if (!report.linesRead) return 'No usable lines in this sample.';
      return count
        ? `${formatCount(count, 'possible issue')} in ${formatCount(report.linesRead, 'recent line')}.`
        : `No known log patterns matched ${formatCount(report.linesRead, 'recent line')}.`;
  }
}

const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });
function Stamp({ value }: { value: string }) {
  return <time dateTime={value}>{localTime.format(new Date(value))}</time>;
}

function Findings({ report }: { report: ServerDiagnostics }) {
  const { container, findings } = report;
  const when = container?.running ? container.startedAt : container?.finishedAt;
  const state = container?.running
    ? 'Running'
    : container?.startedAt || when
      ? 'Stopped'
      : 'No start time recorded';
  return (
    <>
      <p>
        Checked <Stamp value={report.checkedAt} />.
        {container ? (
          <>
            {' '}
            {state}
            {when ? (
              <>
                {container.running ? ' since ' : ' at '}
                <Stamp value={when} />
              </>
            ) : null}
            .{container.exitCode !== null ? <> Exit code {container.exitCode}.</> : null}
          </>
        ) : null}
      </p>
      {report.state === 'available' && report.linesRead > 0 ? (
        <p>
          {report.partial
            ? 'Some output may have been skipped. '
            : 'Only recent output is checked. '}
          Matches may be unrelated to the current problem.
        </p>
      ) : null}
      {findings.length ? (
        <ul
          aria-label="Possible issues in recent logs"
          tabIndex={0}
          className="max-h-[min(45dvh,22rem)] scroll-my-2 divide-y divide-separator overflow-y-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {findings.map(({ code, title, detail, stream, timestamp }, index) => (
            <li className="space-y-1 py-3" key={`${code}-${index}`}>
              <h3 className="font-sans text-subhead font-medium text-label">{title}</h3>
              <p>{detail}</p>
              <p className="text-caption">
                <Stamp value={timestamp} /> ·{' '}
                {stream === 'stderr' ? 'Error output' : 'Standard output'}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

// Keep sampled history local to this console. Line and stats updates must
// neither discard a completed check nor start a new one.
export const LogCheck = memo(function LogCheck({
  serverId,
  context,
}: {
  serverId: string;
  context: string;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const request = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const hint = useId();
  const dismiss = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const session = api.sessionSignal;
  useLayoutEffect(() => {
    const reset = () => {
      request.current?.abort();
      request.current = null;
      if (
        panel.current?.contains(document.activeElement) ||
        dismiss.current === document.activeElement
      )
        trigger.current?.focus();
      setResult(null);
    };
    // Reset before paint. Focus in a layout cleanup can be restored by React
    // to the old list just before its rows disappear.
    reset();
    session.addEventListener('abort', reset);
    return () => {
      session.removeEventListener('abort', reset);
      request.current?.abort();
    };
  }, [serverId, context, session]);

  async function check() {
    if (request.current) {
      request.current.abort();
      request.current = null;
      setResult('cancelled');
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setResult('pending');
    try {
      const data = await api.get<unknown>(`/servers/${serverId}/diagnostics`, {
        signal: controller.signal,
        cache: 'no-store',
        skipAuthRetry: true,
      });
      if (controller.signal.aborted) return;
      const parsed = serverDiagnosticsSchema.parse(data);
      if (parsed.serverId !== serverId) throw new Error('Unexpected server.');
      setResult(parsed);
    } catch (error) {
      if (!controller.signal.aborted) setResult({ error: problem(error) });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const report = result && typeof result === 'object' && 'state' in result ? result : null;
  const error = result && typeof result === 'object' && 'error' in result ? result.error : null;
  return (
    <>
      <div className="flex max-w-full flex-wrap items-center gap-x-3">
        <PageAction
          ref={trigger}
          aria-describedby={hint}
          type="button"
          variant="outline"
          className="h-auto min-h-11 max-w-full px-4 py-2 whitespace-normal"
          onClick={() => void check()}
        >
          {result === 'pending'
            ? 'Cancel check'
            : report
              ? 'Check again'
              : error
                ? 'Retry check'
                : 'Check recent logs'}
        </PageAction>
        {report || error ? (
          <button
            ref={dismiss}
            className="min-h-11 text-subhead font-medium text-label underline underline-offset-2"
            type="button"
            aria-label="Dismiss log check"
            onClick={() => {
              setResult(null);
              trigger.current?.focus();
            }}
          >
            Dismiss
          </button>
        ) : null}
        <span className="sr-only" id={hint}>
          Checks recent output from the current or last stopped game container, including messages
          outside this console view.
        </span>
      </div>
      <div
        ref={panel}
        className={
          result
            ? 'order-last w-full min-w-0 basis-full [&>*]:max-w-prose space-y-1 text-subhead text-label-secondary wrap-anywhere'
            : 'sr-only'
        }
      >
        <p role="status" aria-atomic="true" className="font-medium text-label">
          {result === 'pending' ? (
            'Checking recent container logs…'
          ) : result === 'cancelled' ? (
            'Log check cancelled.'
          ) : report ? (
            <>
              {report.container?.oomKilled ? (
                <span className="block">Docker reported an out-of-memory kill.</span>
              ) : null}
              {report.partial ? 'Partial check. ' : null}
              {summary(report)}
            </>
          ) : null}
        </p>
        {error ? (
          <p role="alert" className="text-danger">
            {error}
          </p>
        ) : null}
        {report ? <Findings report={report} /> : null}
      </div>
    </>
  );
});
