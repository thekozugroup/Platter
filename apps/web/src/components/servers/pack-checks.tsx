import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { formatCount, type ModpackUpdateSummary, type ServerSummary } from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';
import { api, ApiError, errorMessage } from '@/lib/api-client';
import { cn } from '@/lib/utils';

type Check = {
  index: number;
  server: ServerSummary;
  result: ModpackUpdateSummary | null;
  error?: string;
};

function hasUpdate({ result }: Check) {
  return !!(result?.current && result.update);
}

function CheckRow({ check, name }: { check: Check; name: string }) {
  const { server, result, error } = check;
  const { project, current, update } = result ?? {};
  const duplicate = current && update && current.versionNumber === update.versionNumber;
  const linkClass =
    'inline-flex min-h-11 items-center font-medium text-label underline underline-offset-4';
  const to = `/servers/${server.id}/mods`;

  return (
    <li className="grid min-w-0 gap-x-6 gap-y-1 py-3 sm:grid-cols-2 sm:items-center">
      <div className="min-w-0">
        <p className="font-medium text-label">{name}</p>
        {project ? <p className="text-footnote">{project.title}</p> : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4">
        {!project ? (
          <p className="text-danger">{error}</p>
        ) : !current ? (
          <>
            <p>Configured version unknown</p>
            <Link className={linkClass} to={to} aria-label={`Open Mods for ${name}`}>
              Open Mods
            </Link>
          </>
        ) : update ? (
          <>
            <p className="tabular-nums">
              <bdi>
                {current.versionNumber}
                {duplicate && ` (${current.id})`}
              </bdi>
              <span aria-hidden> → </span>
              <span className="sr-only"> to </span>
              <bdi>
                {update.versionNumber}
                {duplicate && ` (${update.id})`}
              </bdi>
            </p>
            <Link
              className={linkClass}
              to={to}
              aria-label={`Review update for ${name}`}
              state={{
                packUpdate: {
                  serverId: server.id,
                  projectId: project.id,
                  expectedVersion: current.id,
                  versionId: update.id,
                },
              }}
            >
              Review update
            </Link>
          </>
        ) : (
          <p>
            <bdi>{current.versionNumber}</bdi> · No newer stable release
          </p>
        )}
      </div>
    </li>
  );
}

export function PackChecks({ servers }: { servers: readonly ServerSummary[] }) {
  const packs = servers.filter((server) => server.modpackSource === 'modrinth');
  if (!packs.length) return null;
  // Polls can replace the row objects without changing either the page or its pack settings.
  const scope = JSON.stringify([
    servers.map(({ id }) => id),
    packs.map(({ id, updatedAt }) => [id, updatedAt]),
  ]);
  return <PageChecks scope={scope} packs={packs} />;
}

function PageChecks({ packs, scope }: { packs: ServerSummary[]; scope: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const statusId = useId();
  const resultsId = useId();
  const active = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'cancelled' | 'done'>('idle');
  const [results, setResults] = useState<Check[]>([]);
  const [expanded, setExpanded] = useState(true);
  const checking = phase === 'checking';

  // Clear changed revisions before paint. Keep the trigger mounted, including
  // when a poll invalidates the result that currently has keyboard focus.
  useLayoutEffect(() => {
    const action = trigger.current;
    if (action?.closest('section')?.contains(document.activeElement)) action.focus();
    setResults([]);
    setPhase('idle');
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [scope]);

  function toggle() {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setPhase('cancelled');
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setResults([]);
    setExpanded(true);
    setPhase('checking');

    let next = 0;
    async function worker() {
      while (!signal.aborted) {
        const index = next++;
        const server = packs[index];
        if (!server) return;
        let check: Check;
        try {
          const result = await api.get<ModpackUpdateSummary>(
            `/servers/${server.id}/modpack/update`,
            { signal },
          );
          check = { index, server, result };
        } catch (error) {
          check = {
            index,
            server,
            result: null,
            error:
              error instanceof ApiError && error.status === 403
                ? 'You don’t have permission to check this pack.'
                : errorMessage(error),
          };
        }
        if (!signal.aborted) setResults((rows) => [...rows, check]);
      }
    }
    void Promise.all([worker(), worker()]).then(() => {
      if (signal.aborted) return;
      active.current = null;
      setPhase('done');
    });
  }

  const showResults = !checking && results.length > 0;
  const updates = results.filter(hasUpdate).length;
  const unknown = results.filter(({ result }) => result && !result.current).length;
  const failed = results.filter(({ result }) => !result).length;
  const progress = `${results.length} of ${packs.length} checked`;
  const summary = [
    progress,
    (updates || (!unknown && !failed)) && formatCount(updates, 'update'),
    unknown && `${unknown} unknown`,
    failed && `${failed} failed`,
  ]
    .filter(Boolean)
    .join(' · ');
  const scroll = results.length > 2;
  const names = new Map<string, number>();
  for (const { name } of packs) names.set(name, (names.get(name) ?? 0) + 1);

  return (
    <section
      aria-label="Modrinth updates"
      className="min-w-0 border-b border-separator pb-4 text-subhead text-label-secondary wrap-anywhere"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <PageAction
          ref={trigger}
          type="button"
          variant="outline"
          aria-describedby={statusId}
          onClick={toggle}
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
        >
          {checking ? 'Cancel check' : 'Check pack updates'}
        </PageAction>
        <p role="status" aria-atomic="true" id={statusId}>
          {phase === 'idle'
            ? `Checks Modrinth for ${formatCount(packs.length, 'server')} on this page. Nothing is installed.`
            : checking
              ? `Checking Modrinth · ${progress}`
              : phase === 'cancelled'
                ? `Check cancelled. ${results.length ? summary : progress}`
                : summary}
        </p>
        {showResults ? (
          <button
            type="button"
            className="min-h-11 text-label underline underline-offset-4"
            aria-controls={resultsId}
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? 'Hide results' : 'Show results'}
          </button>
        ) : null}
      </div>
      {showResults ? (
        <ul
          id={resultsId}
          hidden={!expanded}
          aria-label="Pack check results"
          className={cn(
            'mt-2 max-w-4xl divide-y divide-separator border-t border-separator focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
            scroll && 'max-h-[min(50dvh,26rem)] overflow-y-auto',
          )}
          tabIndex={scroll ? 0 : undefined}
        >
          {results
            .slice()
            .sort((a, b) => Number(hasUpdate(b)) - Number(hasUpdate(a)) || a.index - b.index)
            .map((check) => (
              <CheckRow
                key={check.server.id}
                check={check}
                name={
                  names.get(check.server.name) === 1
                    ? check.server.name
                    : `${check.server.name} (${check.server.primaryAddress || check.server.id})`
                }
              />
            ))}
        </ul>
      ) : null}
    </section>
  );
}
