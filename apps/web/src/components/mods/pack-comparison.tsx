import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  formatBytes,
  MAX_PACK_COMPARISON_BYTES,
  type CompareModpackRequest,
  type ModpackComparison,
} from '@platter/shared';
import { missingFileMetadata, packCheckProblem } from './pack-check-problem';
import { packLoaderName } from './pack-version';
import { PageAction } from '@/components/layout/page-header';
import { usePackComparison } from '@/hooks/use-modpacks';
import { ApiError, errorMessage } from '@/lib/api-client';
import { queryKeys } from '@/lib/query';

export function FileGroup({ label, group }: { label: string; group: ModpackComparison['added'] }) {
  const name = useId();
  if (!group.count) return null;
  return (
    <details className="border-t border-separator">
      <summary
        id={name}
        className="min-h-11 cursor-pointer py-3 font-medium text-label focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {label} ({group.count.toLocaleString()})
      </summary>
      {group.paths.length < group.count ? (
        <p className="pb-3">
          Showing the first {group.paths.length} of {group.count.toLocaleString()} paths.
        </p>
      ) : null}
      <ul
        aria-labelledby={name}
        className="flex max-h-[min(45dvh,20rem)] min-w-0 flex-col gap-2 overflow-y-auto pb-3 font-mono text-caption text-label-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        tabIndex={0}
      >
        {group.paths.map((path) => (
          <li className="shrink-0 wrap-anywhere" key={path}>
            <bdi dir="ltr">{path}</bdi>
          </li>
        ))}
      </ul>
    </details>
  );
}

function FileTotals({
  label,
  index,
  loader,
  version,
}: {
  label: string;
  index: ModpackComparison['current'];
  loader: string;
  version: string | null | undefined;
}) {
  return (
    <div>
      <dt className="font-medium text-label">{label}</dt>
      {version !== undefined ? (
        <dd>
          {packLoaderName(loader)} <bdi>{version ?? 'version unavailable'}</bdi>
        </dd>
      ) : null}
      <dd className="tabular-nums">
        {index.required.toLocaleString()} required · {index.optional.toLocaleString()} optional ·{' '}
        {formatBytes(index.bytes)}
      </dd>
    </div>
  );
}

function ComparisonSummary({ data, loader }: { data: ModpackComparison; loader: string }) {
  const { overrides, loaderVersions } = data;
  // Keep changes outside the index visible even with the report collapsed.
  const counts = overrides
    ? [
        overrides.removed.count && `${overrides.removed.count} removed`,
        overrides.changed.count && `${overrides.changed.count} changed`,
        overrides.added.count && `${overrides.added.count} added`,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const bundled = !overrides
    ? 'comparison unavailable'
    : counts || (overrides.unchanged ? 'no changes' : 'none');
  return (
    <>
      <span className="block">
        <span className="font-medium text-label">Pack index</span>
        {' · '}
        <span>{`${data.removed.count} removed · ${data.changed.count} changed · ${data.added.count} added · ${data.unchanged} unchanged`}</span>
      </span>
      <span className="block">
        <span className="font-medium text-label">Bundled overrides</span>
        {' · '}
        {bundled}
      </span>
      {loaderVersions && (!loaderVersions.current || !loaderVersions.target) ? (
        <span className="block">
          {packLoaderName(loader)} loader version comparison unavailable.
        </span>
      ) : loaderVersions && loaderVersions.current !== loaderVersions.target ? (
        <span className="block">
          {packLoaderName(loader)} loader changes from {loaderVersions.current} to{' '}
          {loaderVersions.target}.
        </span>
      ) : null}
    </>
  );
}

function OverrideChanges({ bundle }: { bundle: ModpackComparison['overrides'] }) {
  if (!bundle)
    return (
      <p className="text-label">
        Bundled server overrides could not be compared. Check the release notes for configuration
        changes.
      </p>
    );
  if (bundle.current.count === 0 && bundle.target.count === 0) {
    return <p>Neither release includes bundled server overrides.</p>;
  }
  const total = (files: typeof bundle.current) =>
    `${files.count.toLocaleString()} ${files.count === 1 ? 'file' : 'files'} (${formatBytes(files.bytes)})`;
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Bundled server overrides">
      <h4 className="font-sans text-subhead font-semibold text-label">Bundled server overrides</h4>
      <p className="tabular-nums">
        {total(bundle.current)} <span aria-hidden>→</span>
        <span className="sr-only">to</span> {total(bundle.target)} ·{' '}
        {bundle.unchanged.toLocaleString()} unchanged
      </p>
      {bundle.removed.count || bundle.changed.count || bundle.added.count ? (
        <div className="border-b border-separator">
          <FileGroup label="Removed overrides" group={bundle.removed} />
          <FileGroup label="Changed overrides" group={bundle.changed} />
          <FileGroup label="Added overrides" group={bundle.added} />
        </div>
      ) : null}
      <p className="max-w-prose">
        These files ship inside the pack. A server override takes priority over a shared file at the
        same path.
      </p>
    </section>
  );
}

function Changes({ data, loader }: { data: ModpackComparison; loader: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
        <FileTotals
          label="Configured release"
          index={data.current}
          loader={loader}
          version={data.loaderVersions?.current}
        />
        <FileTotals
          label="Target release"
          index={data.target}
          loader={loader}
          version={data.loaderVersions?.target}
        />
      </dl>
      <div className="border-b border-separator">
        <FileGroup label="Removed" group={data.removed} />
        <FileGroup label="Changed" group={data.changed} />
        <FileGroup label="Added" group={data.added} />
      </div>
      <p className="max-w-prose">
        These counts include optional server files from each index. Renamed files appear as removed
        and added.
      </p>
      <OverrideChanges bundle={data.overrides} />
      <p className="max-w-prose">Client-only files and files on this server are excluded.</p>
    </div>
  );
}

export function PackComparison({
  serverId,
  input,
  metadataAvailable,
  onExpired,
  returnFocus,
}: {
  serverId: string;
  input: CompareModpackRequest;
  metadataAvailable: boolean;
  onExpired: (message: string) => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const comparison = usePackComparison(serverId, input);
  const [expanded, setExpanded] = useState(true);
  const [cancelled, setCancelled] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const error = cancelled ? null : comparison.error;
  const issue = packCheckProblem(error);
  const dismiss = issue?.retryable === false;
  useEffect(() => {
    // A release without a readable index can still be selected. Invalidate
    // the review only on changed access, configuration or invalid input.
    if (!(error instanceof ApiError) || ![400, 401, 403, 404, 409, 422].includes(error.status))
      return;
    onExpired(errorMessage(error));
    void client.invalidateQueries({ queryKey: queryKeys.servers.detail(serverId), exact: true });
  }, [client, error, onExpired, serverId]);

  // Permission changes can remove the focused action during a transfer.
  useLayoutEffect(() => {
    const section = root.current;
    const trigger = returnFocus.current;
    return () => {
      if (section?.contains(document.activeElement)) trigger?.focus();
    };
  }, [returnFocus]);
  const description = useId();
  const report = useId();
  const { data, isFetching } = comparison;
  if (Math.max(input.currentSize, input.targetSize) > MAX_PACK_COMPARISON_BYTES)
    return (
      <p className="max-w-prose text-subhead text-label-secondary">
        File comparison supports archives up to 256 MiB each. Review the release notes on Modrinth.
      </p>
    );
  if (!metadataAvailable)
    return (
      <p className="max-w-prose text-subhead text-label-secondary">
        Comparison unavailable. {missingFileMetadata} See the release notes on Modrinth.
      </p>
    );
  const action = isFetching
    ? 'Cancel comparison'
    : data
      ? expanded
        ? 'Hide comparison'
        : 'Show comparison'
      : error
        ? dismiss
          ? 'Dismiss'
          : 'Retry comparison'
        : 'Compare pack files';

  return (
    <div
      ref={root}
      className="flex min-w-0 flex-col gap-3 text-subhead text-label-secondary wrap-anywhere"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <PageAction
          type="button"
          variant="outline"
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
          aria-describedby={description}
          aria-label={dismiss ? 'Dismiss comparison error' : undefined}
          {...(data && { 'aria-expanded': expanded, 'aria-controls': report })}
          onClick={() => {
            if (isFetching) {
              setCancelled(true);
              void comparison.cancel();
            } else if (dismiss) void comparison.dismiss();
            else if (data) setExpanded((open) => !open);
            else {
              setCancelled(false);
              void comparison.refetch();
            }
          }}
        >
          {action}
        </PageAction>
        {error ? (
          <p
            role="alert"
            id={dismiss ? description : undefined}
            className="max-w-prose text-danger"
          >
            {issue?.message ?? errorMessage(error)} You can still review the version on Modrinth.
          </p>
        ) : null}
        <p
          role="status"
          aria-atomic="true"
          id={dismiss ? undefined : description}
          className="min-w-0"
        >
          {dismiss ? null : isFetching ? (
            'Downloading and verifying both pack archives…'
          ) : data ? (
            <ComparisonSummary data={data} loader={input.loader} />
          ) : (
            `${cancelled ? 'Comparison cancelled. ' : ''}Downloads ${formatBytes(input.currentSize + input.targetSize)} to the panel host. Server files stay untouched.`
          )}
        </p>
      </div>
      {data ? (
        <div id={report} hidden={!expanded}>
          <Changes data={data} loader={input.loader} />
        </div>
      ) : null}
    </div>
  );
}
