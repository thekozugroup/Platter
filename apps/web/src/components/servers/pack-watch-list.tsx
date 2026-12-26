import { useId, useState } from 'react';
import { Link } from 'react-router';
import type { ModpackWatchBadge, ServerSummary } from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';

type Status = ModpackWatchBadge['status'];
const labels: Record<Status, string> = {
  waiting: 'Check pending',
  update: 'Update available',
  failed: 'Check failed',
  unknown: 'Release not found',
  incompatible: 'Check version and loader',
  paused: 'Checks paused',
  current: 'No newer match',
};
const priority: Status[] = [
  'update',
  'failed',
  'unknown',
  'incompatible',
  'paused',
  'waiting',
  'current',
];

/** One local summary per page. Never turn a background refresh of the
 * dashboard into a catalog request or a bulk change to running games. */
export function PackWatchList({
  servers,
}: {
  servers: readonly Pick<ServerSummary, 'id' | 'name' | 'modpackWatch'>[];
}) {
  const [expanded, setExpanded] = useState(false);
  const heading = useId();
  const rows = servers.flatMap((server) =>
    server.modpackWatch ? [{ server, badge: server.modpackWatch }] : [],
  );
  if (!rows.length) return null;
  rows.sort((a, b) => priority.indexOf(a.badge.status) - priority.indexOf(b.badge.status));
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { server } of rows) {
    if (names.has(server.name)) duplicates.add(server.name);
    names.add(server.name);
  }
  const limit = 4;
  return (
    <section aria-labelledby={heading} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-title-2 text-label" id={heading}>
          Daily pack checks
        </h2>
        <p className="text-subhead text-label-secondary">
          {rows.length} {rows.length === 1 ? 'server' : 'servers'} on this page
        </p>
      </div>
      <ul className="divide-y divide-separator border-y border-separator">
        {rows.slice(0, expanded ? rows.length : limit).map(({ server, badge }) => (
          <li key={server.id}>
            <Link
              className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-5 gap-y-1 rounded-xs py-3 text-subhead wrap-anywhere lg:grid lg:grid-cols-[repeat(3,minmax(0,1fr))_auto] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              to={`/servers/${server.id}/mods#pack-checks`}
            >
              <span className="min-w-0 flex-auto basis-52 font-medium text-label">
                {server.name}
                {duplicates.has(server.name) ? (
                  <span className="block font-mono text-footnote text-label-secondary" dir="ltr">
                    {server.id}
                  </span>
                ) : null}
              </span>
              <span className="min-w-0 flex-1 basis-44 text-label">{labels[badge.status]}</span>
              {badge.checkedAt ? (
                <time
                  className="min-w-0 flex-1 basis-48 text-footnote text-label-secondary tabular sm:text-end"
                  dateTime={badge.checkedAt}
                >
                  {new Date(badge.checkedAt).toLocaleString()}
                </time>
              ) : null}
              <span className="min-w-0 font-medium text-label underline underline-offset-4 lg:col-start-4">
                Open Mods
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {rows.length > limit ? (
        <PageAction
          aria-expanded={expanded}
          className="h-auto min-h-11 max-w-full self-start px-0 py-2 whitespace-normal underline underline-offset-4"
          variant="ghost"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show fewer checks' : `Show all ${rows.length} checks`}
        </PageAction>
      ) : null}
    </section>
  );
}
