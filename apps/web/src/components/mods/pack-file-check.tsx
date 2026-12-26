import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  checkModpackFilesRequestSchema,
  formatBytes,
  MAX_PACK_COMPARISON_BYTES,
  modpackFileCheckSchema,
  type CheckModpackFilesRequest,
  type ModpackBoot,
  type ModpackFileCheck,
  type ModpackVersion,
  type Server,
} from '@platter/shared';
import { Checkbox } from '@/components/ui/checkbox';
import { PageAction } from '@/components/layout/page-header';
import { api, ApiError } from '@/lib/api-client';
import { queryKeys } from '@/lib/query';
import { missingFileMetadata, packCheckProblem } from './pack-check-problem';
import { FileGroup } from './pack-comparison';
import { packTarget } from './pack-version';

// An unsolicited inventory must not enter the report or the query cache.
const requiredOnly = modpackFileCheckSchema.omit({ extraJars: true });

type Trigger = RefObject<HTMLButtonElement | null>;

export function PackFileCheck({
  server,
  current,
  projectId,
  returnFocus,
}: {
  server: Server;
  current: ModpackVersion | null;
  projectId: string;
  returnFocus: Trigger;
}) {
  if (
    !server.permissions.includes('server.view') ||
    !server.permissions.includes('files.read') ||
    !['offline', 'running', 'crashed', 'install_failed'].includes(server.status)
  )
    return null;

  const { MODRINTH_VERSION, MODRINTH_LOADER, VERSION } = server.variables;
  const { loader, gameVersion } = packTarget(current);
  const input = checkModpackFilesRequestSchema.safeParse({
    projectId,
    expectedVersion: MODRINTH_VERSION,
    loader: MODRINTH_LOADER,
    gameVersion: VERSION,
    currentSize: current?.size,
  });
  if (
    !current ||
    current.id !== MODRINTH_VERSION ||
    !loader ||
    loader !== MODRINTH_LOADER ||
    !gameVersion ||
    gameVersion !== VERSION ||
    !input.success
  )
    return (
      <p className="max-w-prose text-subhead text-label-secondary">
        {current && current.size > MAX_PACK_COMPARISON_BYTES
          ? 'Server mod checks support pack archives up to 256 MiB.'
          : 'Checking server mods requires an exact pack version ID, Minecraft version and loader.'}
      </p>
    );

  if (current.fileChecksAvailable === false)
    return <p className="max-w-prose text-subhead text-label-secondary">{missingFileMetadata}</p>;

  // A disabled query can still return cached data on mount. Give it the
  // same boundaries as the visible report, including loss of console access.
  const canReadLogs = server.permissions.includes('console.read');
  const context = JSON.stringify([
    server.status,
    server.startedAt,
    server.containerId,
    canReadLogs,
    server.limits.memoryMb,
    server.variables.JAVA_VERSION,
    server.variables.MEMORY,
  ]);
  return (
    <Check
      key={JSON.stringify([server.id, context, input.data])}
      context={context}
      canReadLogs={canReadLogs}
      running={server.status === 'running'}
      serverId={server.id}
      input={input.data}
      returnFocus={returnFocus}
    />
  );
}

const installerNotes = {
  same: 'The installer record lists the configured release.',
  different: 'The installer record lists a different release.',
  missing: 'No installer record found. This can happen before the first start.',
  unavailable: 'Couldn’t read the installer record.',
} satisfies Record<NonNullable<ModpackFileCheck['installerRecord']>, string>;

function BootNote({ boot, canReadLogs }: { boot: ModpackBoot; canReadLogs: boolean }) {
  const when = (time: string | null) =>
    time ? <time dateTime={time}>{new Date(time).toLocaleString()}</time> : null;
  const checkLog = canReadLogs
    ? 'Check the startup log.'
    : 'Ask the server owner to check the startup log.';
  return (
    <span className="mt-1 block">
      {boot.state === 'staged' ? (
        <>Version saved. Platter has not tried to start it since you saved it.</>
      ) : boot.state === 'attempted' ? (
        <>
          Platter tried to start this version at {when(boot.attemptedAt)}. No readiness signal was
          recorded. {checkLog}
        </>
      ) : boot.state === 'ready' ? (
        <>
          Minecraft reported ready at {when(boot.readyAt)} on the last recorded start for this
          version.
        </>
      ) : (
        <>No startup record for this version. {checkLog}</>
      )}
    </span>
  );
}

function summary(data: ModpackFileCheck) {
  if (!data.expected) return 'No eligible JARs to check.';
  const counts = [
    [data.missing.count, 'missing from disk'],
    [data.changed.count, 'changed'],
    [data.unsafe.count, 'unsafe'],
    [data.unchecked.count, 'unchecked'],
  ] as const;
  const issues = counts
    .filter(([count]) => count)
    .map(([count, label]) => `${count} ${label}`)
    .join(', ');
  return `${data.matched} of ${data.expected} eligible JARs matched.${issues ? ' ' + issues + '.' : ''}${!data.complete ? ' Partial hash check.' : ''}`;
}

function extraSummary(extra: ModpackFileCheck['extraJars']) {
  if (!extra) return 'Extra JAR scan unavailable.';
  if (!extra.count)
    return extra.complete
      ? 'No extra JARs found.'
      : 'Partial filename scan. No extra JARs found so far.';
  const found = `${extra.count.toLocaleString()} extra ${extra.count === 1 ? 'JAR' : 'JARs'} found.`;
  return extra.complete ? found : `Partial filename scan. At least ${found}`;
}

function Report({ data, includeExtraJars }: { data: ModpackFileCheck; includeExtraJars: boolean }) {
  const excluded = [
    [data.excluded.optional, 'optional'],
    [data.excluded.clientOnly, 'client-only'],
    [data.excluded.other, 'other files'],
    [data.excluded.unverifiable, 'unverifiable'],
    [data.excluded.overridden, 'overridden by the pack'],
  ] as const;
  const omitted = excluded.filter(([count]) => count).map(([count, label]) => `${count} ${label}`);
  return (
    <details open={!data.complete || !data.expected || data.matched !== data.expected}>
      <summary className="min-h-11 cursor-pointer py-3 font-medium text-label focus-visible:outline-offset-2 focus-visible:outline-ring">
        Check details
      </summary>
      <FileGroup group={data.missing} label="Missing from disk" />
      <FileGroup group={data.changed} label="Changed" />
      <FileGroup group={data.unsafe} label="Unsafe paths" />
      <FileGroup group={data.unchecked} label="Unchecked" />
      <div className="max-w-prose space-y-2 py-3">
        <p>
          Hashed {formatBytes(data.hashedBytes)} with SHA-512.{' '}
          {includeExtraJars
            ? 'The filename scan is separate. It does not check mod safety.'
            : 'Extra files and mod safety are outside this check.'}
        </p>
        {omitted.length ? <p>The hash check skipped {omitted.join(', ')}.</p> : null}
        {data.changed.count ? <p>Changed files differ in size or SHA-512 hash.</p> : null}
        {data.unsafe.count ? (
          <p>Unsafe paths were skipped. Look for links or unexpected file types.</p>
        ) : null}
        {data.unchecked.count ? (
          <p>The time limit was reached. Try again when the server is quieter.</p>
        ) : null}
      </div>
    </details>
  );
}

function problem(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403)
      return 'File access is unavailable. Check your permissions.';
    if (error.status === 429) return 'Too many checks. Wait a minute before trying again.';
    if (error.status === 409 || error.status === 404)
      return 'The server or pack may have changed. Check for pack updates again.';
  }
  return 'Could not verify server mods. Check the server and Modrinth connection, then retry.';
}

function Check({
  serverId,
  input,
  context,
  canReadLogs,
  running,
  returnFocus,
}: {
  serverId: string;
  context: string;
  canReadLogs: boolean;
  running: boolean;
  input: CheckModpackFilesRequest;
  returnFocus: Trigger;
}) {
  const client = useQueryClient();
  const [includeExtraJars, setIncludeExtraJars] = useState(false);
  const request = includeExtraJars ? { ...input, includeExtraJars: true } : input;
  const key = [...queryKeys.servers.modpack(serverId), 'check-files', request, context] as const;
  // Explicit POST only. Never poll, auto-retry or retain disk paths after leaving.
  const check = useQuery({
    queryKey: key,
    enabled: false,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      const schema = includeExtraJars ? modpackFileCheckSchema : requiredOnly;
      const result: ModpackFileCheck = schema.parse(
        await api.post<unknown>(`/servers/${serverId}/modpack/check-files`, request, { signal }),
      );
      if (result.projectId !== input.projectId || result.versionId !== input.expectedVersion)
        throw new Error('Unexpected pack release.');
      const issues = [result.missing, result.changed, result.unsafe, result.unchecked];
      if (
        issues.reduce((sum, group) => sum + group.count, result.matched) !== result.expected ||
        issues.some(
          (group) =>
            group.paths.length > group.count ||
            group.paths.some((path) => !/^mods\/[^/\\]+\.jar$/i.test(path)),
        )
      ) {
        throw new Error('Invalid mod file report.');
      }
      return result;
    },
  });
  const [cancelled, setCancelled] = useState(false);
  const description = useId();
  const extrasId = useId();
  const extrasHint = useId();
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const section = root.current,
      trigger = returnFocus.current;
    return () => {
      if (section?.contains(document.activeElement)) trigger?.focus();
    };
  }, [returnFocus]);
  const pending = check.isFetching;
  const settled = !pending && !cancelled && check.isFetchedAfterMount;
  const data = settled && check.isSuccess ? check.data : null;
  const boot = data?.boot;
  const loader = running && canReadLogs && boot?.state === 'ready' ? boot.loader : null;
  const error = settled ? check.error : null;
  const issue = packCheckProblem(error);
  const dismiss = issue?.retryable === false;
  const action = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = action.current;
    if (!settled || !row?.contains(document.activeElement)) return;
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom > 0 && bounds.top < window.innerHeight)
      row.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  }, [settled]);
  return (
    <div
      ref={root}
      className="flex min-w-0 flex-col gap-1 text-subhead text-label-secondary wrap-anywhere"
    >
      <div className="max-w-prose">
        <div className="flex min-h-11 items-center gap-3">
          <Checkbox
            id={extrasId}
            className="hit-target"
            checked={includeExtraJars}
            aria-label="Look for extra JARs"
            aria-describedby={extrasHint}
            onCheckedChange={({ checked }) => {
              void client.resetQueries({ queryKey: key, exact: true });
              setCancelled(pending);
              setIncludeExtraJars(checked === true);
            }}
          />
          <label
            htmlFor={extrasId}
            className="inline-flex min-h-11 cursor-pointer items-center font-medium text-label"
          >
            Look for extra JARs
          </label>
        </div>
        <p id={extrasHint} className={includeExtraJars ? undefined : 'sr-only'}>
          Compares filenames directly in <code>mods/</code> with the pack index and bundled files,
          including optional and client-only entries. Platter does not read the contents of extra
          JARs.
        </p>
      </div>
      <div ref={action} className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <PageAction
          type="button"
          variant="outline"
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
          aria-describedby={
            includeExtraJars && !dismiss ? `${description} ${extrasHint}` : description
          }
          aria-label={dismiss ? 'Dismiss file check error' : undefined}
          onClick={() => {
            setCancelled(pending);
            if (dismiss) void client.resetQueries({ queryKey: key, exact: true });
            else if (pending) void client.cancelQueries({ queryKey: key, exact: true });
            else {
              // Refetch alone retains old paths on failure or cancellation.
              if (client.getQueryData(key))
                void client.resetQueries({ queryKey: key, exact: true });
              void check.refetch({ cancelRefetch: false });
            }
          }}
        >
          {pending
            ? 'Cancel file check'
            : data
              ? 'Check again'
              : error
                ? dismiss
                  ? 'Dismiss'
                  : 'Retry file check'
                : 'Check server mods'}
        </PageAction>
        <div className="min-w-0 flex-1 basis-64 max-w-prose">
          <p role="status" aria-atomic="true" className="max-w-prose text-label empty:sr-only">
            {pending ? (
              'Verifying the pack and checking server files…'
            ) : cancelled ? (
              'File check cancelled.'
            ) : data ? (
              <>
                {loader === 'different' ? (
                  <span className="block font-medium text-danger">
                    The logged Minecraft or loader version differs from the pack. Check pack
                    requirements before players join.{' '}
                  </span>
                ) : null}
                {boot?.settingsChanged ? (
                  <span className="block font-medium">
                    Java or memory settings have changed since the last start attempt. Review them
                    before restarting.{' '}
                  </span>
                ) : null}
                {data.installerRecord ? (
                  <span className="block font-medium">{installerNotes[data.installerRecord]} </span>
                ) : null}
                {summary(data)}{' '}
                {includeExtraJars ? (
                  <span className="block font-medium">{extraSummary(data.extraJars)} </span>
                ) : null}
                {data.installerRecord === 'different' && (!boot || boot.state === 'staged')
                  ? 'For a new pin, check again after the next start. '
                  : null}
                <time className="text-label-secondary" dateTime={data.checkedAt}>
                  Checked {new Date(data.checkedAt).toLocaleString()}.
                </time>{' '}
                {boot ? <BootNote boot={boot} canReadLogs={canReadLogs} /> : null}
                {loader === 'same' ? (
                  <span className="block">
                    {' '}
                    The startup log matches the pack’s Minecraft and loader versions.
                  </span>
                ) : loader === 'unavailable' ? (
                  <span className="block"> Couldn’t verify the running loader version.</span>
                ) : null}
              </>
            ) : null}
          </p>
          {error ? (
            <p
              role="alert"
              id={dismiss ? description : undefined}
              className="max-w-prose text-danger"
            >
              {issue?.message ?? problem(error)}
            </p>
          ) : null}
          <p
            id={dismiss ? undefined : description}
            className={pending || cancelled || settled ? 'sr-only' : undefined}
          >
            Downloads {formatBytes(input.currentSize)} for the configured release (ID{' '}
            <bdi>{input.expectedVersion}</bdi>). Reads the installer record and checks required{' '}
            <code>mods/*.jar</code> files without uploading or running them.
          </p>
        </div>
      </div>
      {data || error || cancelled ? (
        <p className="max-w-prose">
          Each check downloads {formatBytes(input.currentSize)} for release{' '}
          <bdi>{input.expectedVersion}</bdi>.
        </p>
      ) : null}
      {data ? (
        <>
          <p className="max-w-prose">
            {data.installerRecord === 'same' || data.installerRecord === 'different'
              ? 'The record can be edited without changing any JARs. '
              : null}
            The server image may skip incompatible mods.{' '}
            {data.boot
              ? 'A readiness signal cannot tell you which mods loaded.'
              : 'This check cannot confirm that the pack installed or started.'}
          </p>
          {data.extraJars?.count ? (
            <>
              <p className="max-w-prose">
                These JARs may be local mods you added intentionally. Review them against your
                server setup.
              </p>
              <FileGroup
                group={data.extraJars}
                label={data.extraJars.complete ? 'Extra JARs' : 'Extra JARs found so far'}
              />
            </>
          ) : null}
          <Report data={data} includeExtraJars={includeExtraJars} />
        </>
      ) : null}
    </div>
  );
}
