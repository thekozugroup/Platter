import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  formatCount,
  modpackUpdateBatchRequestSchema,
  modpackUpdateBatchResponseSchema,
  modpackUpdateSummarySchema,
  type ModpackUpdateSummary,
  type ServerSummary,
} from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';
import { api, ApiError } from '@/lib/api-client';
import { cn } from '@/lib/utils';

type Target = { index: number; server: ServerSummary };
type Check = Target & {
  result: ModpackUpdateSummary | null;
  issue?: 'incompatible' | 'unavailable';
  error?: string;
  reviewConflict?: boolean;
};

function groupsFor(packs: ServerSummary[]) {
  // Group numbers are local to this page. Zero denotes a real group.
  const groups = new Map<number | string, Target[]>();
  packs.forEach((server, index) => {
    const key = server.modpackGroup ?? server.id;
    const row = { index, server };
    const members = groups.get(key);
    if (members) members.push(row);
    else groups.set(key, [row]);
  });
  return [...groups.values()];
}

async function checkGroup(group: Target[], signal: AbortSignal): Promise<Check[]> {
  if (group.length === 1) {
    const row = group[0]!;
    const data = await api.get<unknown>(`/servers/${row.server.id}/modpack/update`, { signal });
    return [{ ...row, result: modpackUpdateSummarySchema.parse(data) }];
  }

  const body = modpackUpdateBatchRequestSchema.parse({
    serverIds: group.map(({ server }) => server.id),
  });
  const response = await api.post<unknown>('/modpacks/updates', body, { signal });
  const { results } = modpackUpdateBatchResponseSchema.parse(response);
  // Never match by response order or present a partial/misdirected batch.
  const byId = new Map(results.map((item) => [item.serverId, item]));
  if (byId.size !== group.length || results.length !== group.length)
    throw new Error('Unexpected batch size.');
  return group.map((row) => {
    const item = byId.get(row.server.id);
    if (!item) throw new Error('Unexpected server in batch.');
    if (item.status === 'incompatible' || item.status === 'unavailable')
      return { ...row, result: null, issue: item.status };
    return { ...row, result: item.summary };
  });
}

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'You don’t have permission to check this pack.';
    if (error.status === 429) return 'Too many checks. Wait a minute before retrying.';
    if (error.status === 409)
      return 'Refresh the list or check the Minecraft version and loader in Mods.';
  }
  return 'Could not check this pack. Try again.';
}

function hasUpdate({ result }: Check) {
  return !!(result?.current && result.update);
}

function CheckRow({ check, name }: { check: Check; name: string }) {
  const { server, result, issue, error } = check;
  const { project, current, update } = result ?? {};
  const duplicate = current && update && current.versionNumber === update.versionNumber;
  const linkClass =
    'inline-flex min-h-11 items-center font-medium text-label underline underline-offset-4';
  const to = `/servers/${server.id}/mods`;
  const openMods = (
    <Link className={linkClass} to={to} aria-label={`Open Mods for ${name}`}>
      Open Mods
    </Link>
  );

  return (
    <li className="grid min-w-0 gap-x-6 gap-y-1 py-3 sm:grid-cols-2 sm:items-center">
      <div className="min-w-0">
        <p className="font-medium text-label">{name}</p>
        {project ? <p className="text-footnote">{project.title}</p> : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4">
        {error || issue === 'unavailable' ? (
          <>
            <p className="text-danger">
              {error ?? 'Pack check unavailable. Refresh the server list.'}
            </p>
            {check.reviewConflict ? openMods : null}
          </>
        ) : !project || !current ? (
          <>
            <p>
              {issue === 'incompatible'
                ? 'Pack version incompatible with this Minecraft version or loader'
                : 'Configured version unknown'}
            </p>
            {openMods}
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
    packs.map(({ id, updatedAt, modpackGroup, name, primaryAddress }) => [
      id,
      updatedAt,
      modpackGroup,
      name,
      primaryAddress,
    ]),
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
  const session = api.sessionSignal;
  useLayoutEffect(() => {
    const cancel = () => {
      active.current?.abort();
      active.current = null;
    };
    const reset = () => {
      cancel();
      const action = trigger.current;
      if (action?.closest('section')?.contains(document.activeElement)) action.focus();
      setResults([]);
      setPhase('idle');
    };
    reset();
    session.addEventListener('abort', reset);
    return () => {
      session.removeEventListener('abort', reset);
      cancel();
    };
  }, [scope, session]);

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

    const groups = groupsFor(packs);
    let next = 0;
    async function worker() {
      while (!signal.aborted) {
        const group = groups[next++];
        if (!group) return;
        let checked: Check[];
        try {
          checked = await checkGroup(group, signal);
        } catch (error) {
          // A singleton can return 409 for either a changed pack or an
          // incompatible runtime. Neither is a verified update.
          const reviewConflict = error instanceof ApiError && error.status === 409;
          checked = group.map((row) => ({
            ...row,
            result: null,
            error: failure(error),
            reviewConflict,
          }));
        }
        if (!signal.aborted) setResults((rows) => [...rows, ...checked]);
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
  const incompatible = results.filter(({ issue }) => issue === 'incompatible').length;
  const unavailable = results.filter(({ issue }) => issue === 'unavailable').length;
  const failed = results.filter(({ error }) => error).length;
  const allKnown =
    results.length === packs.length && results.every(({ result }) => result?.current);
  const progress = `${results.length} of ${packs.length} checked`;
  const summary = [
    progress,
    (updates || allKnown) && formatCount(updates, 'update'),
    unknown && `${unknown} unknown`,
    incompatible && `${incompatible} incompatible`,
    unavailable && `${unavailable} unavailable`,
    failed && `${failed} failed`,
  ]
    .filter(Boolean)
    .join(' · ');
  const scroll = results.length > 2;
  const names = new Map<string, number>();
  const addresses = new Map<string, number>();
  for (const { name, primaryAddress } of packs) {
    names.set(name, (names.get(name) ?? 0) + 1);
    if (primaryAddress) addresses.set(primaryAddress, (addresses.get(primaryAddress) ?? 0) + 1);
  }
  function label({ name, primaryAddress, id }: ServerSummary) {
    if (names.get(name) === 1) return name;
    return `${name} (${primaryAddress && addresses.get(primaryAddress) === 1 ? primaryAddress : id})`;
  }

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
            scroll && 'max-h-[min(50dvh,26rem)] overflow-y-auto px-1',
          )}
          tabIndex={scroll ? 0 : undefined}
        >
          {results
            .slice()
            .sort((a, b) => Number(hasUpdate(b)) - Number(hasUpdate(a)) || a.index - b.index)
            .map((check) => (
              <CheckRow key={check.server.id} check={check} name={label(check.server)} />
            ))}
        </ul>
      ) : null}
    </section>
  );
}
