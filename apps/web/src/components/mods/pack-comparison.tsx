import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  formatBytes,
  formatCount,
  modpackConfigCheckSchema,
  type ModpackConfigCheck,
  MAX_PACK_COMPARISON_BYTES,
  type CompareModpackRequest,
  type ModpackComparison,
} from '@platter/shared';
import { missingFileMetadata, packCheckProblem } from './pack-check-problem';
import { packLoaderName } from './pack-version';
import { Checkbox } from '@/components/ui/checkbox';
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
        className="flex max-h-[min(45dvh,20rem)] min-w-0 scroll-my-2 flex-col gap-2 overflow-y-auto pb-3 font-mono text-caption text-label-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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

const settingsRisk = {
  changed: 'The pack changes server.properties. Back up your settings before starting.',
  supplied: 'The target pack includes server.properties. Back up your settings before starting.',
  removed: 'The pack drops server.properties. The installer may remove your local copy.',
  unavailable: 'Could not check whether the pack supplies server.properties.',
} satisfies Record<NonNullable<ModpackComparison['serverProperties']>, string>;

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
      {data.reusedJars?.count ? (
        <span className="block font-medium text-label">
          {formatCount(data.reusedJars.count, 'JAR')} changed without a rename. The installer may
          keep older copies.
        </span>
      ) : null}
      {data.serverProperties ? (
        <span className="block font-medium text-label">{settingsRisk[data.serverProperties]}</span>
      ) : null}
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
        Back up local edits.{' '}
        {bundle.target.count
          ? 'The installer may replace them even when the bundled file is unchanged. '
          : null}
        {bundle.removed.count ? 'It may delete files dropped by the pack. ' : null}
        {bundle.target.count ? 'Server overrides take priority over shared files.' : null}
      </p>
    </section>
  );
}

function configSummary(check: ModpackConfigCheck | null) {
  if (!check) return 'Check unavailable. Review the files on the server.';
  const issues =
    check.conflicts.count +
    check.modified.count +
    check.removedModified.count +
    check.missing.count;
  const partial = !check.complete || check.unsafe.count || check.unchecked.count || check.omitted;
  if (issues)
    return `${partial ? 'Incomplete check. ' : ''}${formatCount(issues, 'file')} to review.`;
  if (partial) return 'Incomplete check. Some paths could not be verified.';
  if (!check.matchedCurrent && !check.matchedTarget && !check.pending)
    return 'Neither pack lists bundled config files.';
  return 'No config issues found among the checked paths.';
}

function ConfigDetails({ check }: { check: ModpackConfigCheck }) {
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Server config findings">
      {check.omitted ? (
        <p className="font-medium text-label">
          {formatCount(check.omitted, 'path')} omitted from the check.
        </p>
      ) : null}
      <div>
        <FileGroup
          label="New pack files that conflict with existing files"
          group={check.conflicts}
        />
        <FileGroup label="Local files that differ from both packs" group={check.modified} />
        <FileGroup
          label="Locally edited files dropped by the target pack"
          group={check.removedModified}
        />
        <FileGroup label="Configured files missing on this server" group={check.missing} />
        <FileGroup label="Unsafe paths skipped" group={check.unsafe} />
        <FileGroup label="Unchecked paths" group={check.unchecked} />
      </div>
      <p className="tabular-nums">
        {formatCount(check.matchedTarget, 'target match', 'target matches')}
        {' · '}
        {formatCount(check.matchedCurrent, 'match', 'matches')} with only the configured version
        {' · '}
        {formatCount(check.pending, 'new file')} absent locally
        {' · '}
        {formatBytes(check.hashedBytes)} hashed
      </p>
      <p className="max-w-prose">
        Files may change after this check. Back up local edits before switching packs. The installer
        may replace them or remove files the target pack drops.
      </p>
    </section>
  );
}

function Changes({
  data,
  loader,
  config,
}: {
  data: ModpackComparison;
  loader: string;
  config?: ModpackConfigCheck | null;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {config ? <ConfigDetails check={config} /> : null}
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
      {data.reusedJars?.count ? (
        <section className="min-w-0" aria-label="Same-name JAR changes">
          <FileGroup label="Changed JARs at the same path" group={data.reusedJars} />
          <p className="max-w-prose">
            Check required JARs after startup. This list compares size or a shared checksum for
            indexed server files directly in <code>mods/</code>, including optional server JARs. It
            excludes hidden or overlong names and JARs supplied only by bundled overrides.
          </p>
        </section>
      ) : null}
      <OverrideChanges bundle={data.overrides} />
      <p className="max-w-prose">
        {config === undefined
          ? 'Client-only files and files on this server are excluded.'
          : 'Pack indexes and bundled overrides exclude client-only files.'}
      </p>
    </div>
  );
}

export function PackComparison({
  serverId,
  canCheckConfig,
  input,
  metadataAvailable,
  onExpired,
  returnFocus,
}: {
  serverId: string;
  canCheckConfig: boolean;
  input: Omit<CompareModpackRequest, 'checkLocalConfig'>;
  metadataAvailable: boolean;
  onExpired: (message: string) => void;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const [local, setLocal] = useState(false);
  const requested = canCheckConfig && local;
  const comparison = usePackComparison(
    serverId,
    requested ? { ...input, checkLocalConfig: true } : input,
  );
  const configId = useId();
  const configHint = useId();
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
    onExpired(
      requested
        ? 'The pack or your access changed. Check for pack updates again.'
        : errorMessage(error),
    );
    void client.invalidateQueries({ queryKey: queryKeys.servers.detail(serverId), exact: true });
  }, [client, error, onExpired, requested, serverId]);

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
  const primary = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLSpanElement>(null);
  const { isFetching } = comparison;
  const data = requested && (cancelled || error || isFetching) ? undefined : comparison.data;
  const size = formatBytes(input.currentSize + input.targetSize);
  useLayoutEffect(() => {
    if (requested && data && document.activeElement === primary.current)
      summary.current?.scrollIntoView?.({ block: 'nearest' });
  }, [requested, data]);
  // Older APIs can return just the pack comparison. Never treat an absent
  // report as a successful local check or show one without explicit consent.
  const config =
    requested && data
      ? (modpackConfigCheckSchema.safeParse(data.localConfig).data ?? null)
      : undefined;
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
      {canCheckConfig ? (
        <div>
          <div className="flex min-h-11 items-center gap-3">
            <Checkbox
              id={configId}
              className="hit-target"
              aria-label="Check server config files"
              aria-describedby={configHint}
              checked={requested}
              onCheckedChange={({ checked }) => {
                void comparison.dismiss();
                setLocal(checked === true);
                setCancelled(isFetching);
                setExpanded(true);
              }}
            />
            <label
              htmlFor={configId}
              className="inline-flex min-h-11 items-center cursor-pointer font-medium text-label"
            >
              Check server config files
            </label>
          </div>
          <p id={configHint} className="max-w-prose">
            Reads only config/ and defaultconfigs/ files listed by either pack. Contents and hashes
            stay on the server.
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <PageAction
          ref={primary}
          type="button"
          variant="outline"
          className="h-auto min-h-11 max-w-full px-[min(1.25rem,5vw)] py-2 whitespace-normal"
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
            {issue?.message ??
              (requested && error instanceof ApiError && error.status === 503
                ? 'Unable to check server config. Retry or compare just the pack files.'
                : errorMessage(error))}{' '}
            You can still review the version on Modrinth.
          </p>
        ) : null}
        <p
          role="status"
          aria-atomic="true"
          id={dismiss ? undefined : description}
          className="min-w-0"
        >
          {dismiss ? null : isFetching ? (
            requested ? (
              'Comparing both archives and checking server config files…'
            ) : (
              'Downloading and verifying both pack archives…'
            )
          ) : data ? (
            <>
              {config !== undefined ? (
                <>
                  <span ref={summary} className="block scroll-my-2">
                    <span className="font-medium text-label">Server config</span>
                    {' · '}
                    {configSummary(config)}
                  </span>
                  {config ? (
                    <time className="block" dateTime={config.checkedAt}>
                      Checked {new Date(config.checkedAt).toLocaleString()}
                    </time>
                  ) : null}
                </>
              ) : null}
              <ComparisonSummary data={data} loader={input.loader} />
            </>
          ) : (
            `${cancelled ? 'Comparison cancelled. ' : ''}Downloads ${size} to the panel host. ${requested ? 'No server files are changed.' : 'Server files stay untouched.'}`
          )}
        </p>
        {config !== undefined ? (
          <PageAction
            type="button"
            variant="ghost"
            className="h-auto min-h-11 max-w-full px-2 py-2 whitespace-normal"
            onClick={() => {
              primary.current?.focus();
              setExpanded(true);
              void comparison.refetch();
            }}
          >
            Recheck ({size} download)
          </PageAction>
        ) : null}
      </div>
      {data ? (
        <div id={report} hidden={!expanded}>
          <Changes data={data} loader={input.loader} config={config} />
        </div>
      ) : null}
    </div>
  );
}
