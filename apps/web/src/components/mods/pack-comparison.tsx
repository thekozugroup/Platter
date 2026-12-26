import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  formatBytes,
  MAX_PACK_COMPARISON_BYTES,
  type CompareModpackRequest,
  type ModpackComparison,
} from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';
import { usePackComparison } from '@/hooks/use-modpacks';
import { ApiError, errorMessage } from '@/lib/api-client';
import { queryKeys } from '@/lib/query';

function FileGroup({ label, group }: { label: string; group: ModpackComparison['added'] }) {
  if (!group.count) return null;
  return (
    <details className="border-t border-separator">
      <summary className="min-h-11 cursor-pointer py-3 font-medium text-label focus-visible:outline-offset-2 focus-visible:outline-ring">
        {label} ({group.count.toLocaleString()})
      </summary>
      {group.paths.length < group.count ? (
        <p className="pb-3">
          Showing the first {group.paths.length} of {group.count.toLocaleString()} paths.
        </p>
      ) : null}
      <ul
        aria-label={`${label} file paths`}
        className="flex max-h-[min(45dvh,20rem)] min-w-0 flex-col gap-2 overflow-y-auto pb-3 font-mono text-caption text-label-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        tabIndex={
          group.paths.length > 5 || group.paths.some((path) => path.length > 64) ? 0 : undefined
        }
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

function FileTotals({ label, index }: { label: string; index: ModpackComparison['current'] }) {
  return (
    <div>
      <dt className="font-medium text-label">{label}</dt>
      <dd className="tabular-nums">
        {index.required.toLocaleString()} required · {index.optional.toLocaleString()} optional ·{' '}
        {formatBytes(index.bytes)}
      </dd>
    </div>
  );
}

function Changes({ data }: { data: ModpackComparison }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
        <FileTotals label="Configured release" index={data.current} />
        <FileTotals label="Target release" index={data.target} />
      </dl>
      <div className="border-b border-separator">
        <FileGroup label="Removed" group={data.removed} />
        <FileGroup label="Changed" group={data.changed} />
        <FileGroup label="Added" group={data.added} />
      </div>
      <p className="max-w-prose">
        This compares server files listed in each pack index, including optional files. Renamed
        files appear as removed and added. Bundled overrides and local files are excluded.
      </p>
    </div>
  );
}

export function PackComparison({
  serverId,
  input,
  onExpired,
  returnFocus,
}: {
  serverId: string;
  input: CompareModpackRequest;
  onExpired: (message: string) => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const comparison = usePackComparison(serverId, input);
  const [expanded, setExpanded] = useState(true);
  const [cancelled, setCancelled] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const error = cancelled ? null : comparison.error;
  useEffect(() => {
    if (!(error instanceof ApiError) || error.retryable) return;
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
  const action = isFetching
    ? 'Cancel comparison'
    : data
      ? expanded
        ? 'Hide comparison'
        : 'Show comparison'
      : error
        ? 'Retry comparison'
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
          {...(data && { 'aria-expanded': expanded, 'aria-controls': report })}
          onClick={() => {
            if (isFetching) {
              setCancelled(true);
              void comparison.cancel();
            } else if (data) setExpanded((open) => !open);
            else {
              setCancelled(false);
              void comparison.refetch();
            }
          }}
        >
          {action}
        </PageAction>
        {error ? (
          <p role="alert" className="max-w-prose text-danger">
            {errorMessage(error)} You can still review the version on Modrinth.
          </p>
        ) : null}
        <p role="status" aria-atomic="true" id={description} className="min-w-0">
          {isFetching
            ? 'Downloading and verifying both pack archives…'
            : data
              ? `${data.removed.count} removed · ${data.changed.count} changed · ${data.added.count} added · ${data.unchanged} unchanged`
              : `${cancelled ? 'Comparison cancelled. ' : ''}Downloads ${formatBytes(input.currentSize + input.targetSize)} to the panel host. Server files stay untouched.`}
        </p>
      </div>
      {data ? (
        <div id={report} hidden={!expanded}>
          <Changes data={data} />
        </div>
      ) : null}
    </div>
  );
}
