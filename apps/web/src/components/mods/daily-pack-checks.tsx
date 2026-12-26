import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import {
  modpackWatchSchema,
  watchBadge,
  type ModpackWatch,
  type ModpackWatchPin,
  type Server,
  type SetModpackWatchRequest,
} from '@platter/shared';
import { PageAction } from '@/components/layout/page-header';
import { packLoaderName } from '@/components/mods/pack-version';
import { api, ApiError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth';
import { queryKeys } from '@/lib/query';

type CheckedServer = Pick<Server, 'id' | 'ownerId' | 'permissions' | 'status' | 'variables'>;

const action = 'h-auto min-h-11 max-w-full py-2 whitespace-normal';
const focus =
  'rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

function matches(server: CheckedServer, pin: ModpackWatchPin) {
  return (
    server.variables.MODRINTH_MODPACK === pin.projectId &&
    server.variables.MODRINTH_VERSION === pin.versionId &&
    server.variables.VERSION === pin.gameVersion &&
    server.variables.MODRINTH_LOADER === pin.loader
  );
}

function resultText(check: ModpackWatch) {
  switch (watchBadge(check)?.status) {
    case 'paused':
      return 'Checks paused. Review this release before resuming.';
    case 'waiting':
      return 'Waiting for the next check.';
    case 'update':
      return `A newer stable release is available · ${check.summary?.update?.versionNumber}`;
    case 'current':
      return 'No newer stable release matched this Minecraft version and loader.';
    case 'unknown':
      return 'Modrinth could not match this release. Check the configured version.';
    case 'incompatible':
      return 'Check the pack’s Minecraft version and loader. They no longer match.';
    case 'failed':
      return 'The last daily check failed. Check for pack updates manually or wait for the next attempt.';
    default:
      return null;
  }
}

/** Only the server owner and panel administrators share a saved check.
 * Replacing the viewer or pin closes any open confirmation immediately. */
export function DailyPackChecks({ server }: { server: CheckedServer }) {
  const { user, isAdmin } = useAuth();
  if (
    !user ||
    (!isAdmin && user.id !== server.ownerId) ||
    !server.permissions.includes('server.view') ||
    !server.permissions.includes('server.update')
  )
    return null;
  const { MODRINTH_MODPACK, MODRINTH_VERSION, MODRINTH_LOADER, VERSION } = server.variables;
  const scope = JSON.stringify([
    user.id,
    server.ownerId,
    server.id,
    MODRINTH_MODPACK,
    MODRINTH_VERSION,
    MODRINTH_LOADER,
    VERSION,
  ]);
  return <CheckSetting key={scope} scope={scope} server={server} />;
}

function CheckSetting({ server, scope }: { server: CheckedServer; scope: string }) {
  const client = useQueryClient();
  const key = [...queryKeys.servers.modpack(server.id), 'watch', scope] as const;
  const url = `/servers/${server.id}/modpack/watch`;
  const { hash } = useLocation();
  const label = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const setup = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLParagraphElement>(null);
  const [review, setReview] = useState<ModpackWatch | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) =>
      modpackWatchSchema.parse(await api.get<ModpackWatch>(url, { signal })),
    retry: false,
    gcTime: 0,
    // Only read Platter's local result. The browser never schedules a
    // registry check. Poll briefly while a due result is outstanding.
    refetchInterval: ({ state: { data, status } }) => {
      if (status === 'error' || data?.state !== 'on') return false;
      if (!data.status || (data.nextCheckAt && Date.parse(data.nextCheckAt) <= Date.now()))
        return 10_000;
      return 60_000;
    },
  });
  const save = useMutation({
    mutationFn: async (request: SetModpackWatchRequest) =>
      modpackWatchSchema.parse(await api.put<ModpackWatch>(url, request)),
    retry: false,
    networkMode: 'always',
  });
  useEffect(() => {
    if (
      hash === '#pack-checks' &&
      (!document.activeElement || document.activeElement === document.body)
    )
      heading.current?.focus();
  }, [hash]);
  useEffect(() => {
    if (review) details.current?.focus();
  }, [review]);

  const watch = query.data;
  const paused = watch?.state === 'paused';
  const enabled = watch?.state === 'on';
  const inactive = server.status === 'suspended' || server.status === 'deleting';
  const mismatch =
    watch && (watch.serverId !== server.id || (watch.pin && !matches(server, watch.pin)));
  const changed = review && (watch?.revision !== review.revision || watch?.state !== review.state);
  const message =
    mismatch || changed
      ? 'The pack or its daily check changed. Refresh before continuing.'
      : notice;

  function refresh() {
    setReview(null);
    setNotice(null);
    heading.current?.focus();
    void client.invalidateQueries({ queryKey: queryKeys.servers.detail(server.id), exact: true });
    void query.refetch();
  }

  function update(request: SetModpackWatchRequest) {
    if (save.isPending) return;
    setNotice(null);
    // Keep focus on a stable element while the active control disappears.
    heading.current?.focus();
    save.mutate(request, {
      onSuccess: async (current) => {
        await client.cancelQueries({ queryKey: key });
        client.setQueryData(key, current);
        setReview(null);
        void client.invalidateQueries({ queryKey: queryKeys.servers.lists });
      },
      onError: (cause) => {
        setReview(null);
        setNotice(
          cause instanceof ApiError && cause.status === 409
            ? 'The pack or its daily check changed. Refresh and review it again.'
            : 'Could not confirm the change. Refresh to check the saved setting.',
        );
        void client.invalidateQueries({ queryKey: queryKeys.servers.lists });
      },
    });
  }

  return (
    <section
      aria-labelledby={label}
      id="pack-checks"
      className="scroll-mt-24 border-y border-separator py-3 text-subhead text-label-secondary wrap-anywhere"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3
          ref={heading}
          tabIndex={-1}
          id={label}
          className={`font-sans text-body font-medium text-label ${focus}`}
        >
          Daily pack checks
        </h3>
        <span aria-live="polite" className="text-footnote">
          {query.isPending
            ? 'Loading…'
            : save.isPending
              ? 'Saving…'
              : query.isError || message
                ? 'Refresh needed'
                : enabled
                  ? 'On'
                  : paused
                    ? 'Paused'
                    : watch?.state === 'off'
                      ? 'Off'
                      : 'Unavailable'}
        </span>
      </div>
      {query.isError || message ? (
        <div className="mt-2">
          <p role="alert">{message ?? 'Could not load daily checks.'}</p>
          <PageAction
            variant="outline"
            className={action}
            disabled={query.isFetching || save.isPending}
            onClick={refresh}
          >
            Refresh daily checks
          </PageAction>
        </div>
      ) : watch ? (
        <div className="mt-1 flex flex-col items-start gap-2">
          {watch.state === 'unsupported' || !watch.pin ? (
            <p>
              Choose an exact Modrinth release, Minecraft version and loader to enable daily checks.
            </p>
          ) : review?.pin ? (
            <>
              <p ref={details} tabIndex={-1} className={focus}>
                Check project <code>{review.pin.projectId}</code>, release{' '}
                <code>{review.pin.versionId}</code> for Minecraft {review.pin.gameVersion} ·{' '}
                {packLoaderName(review.pin.loader)}.
              </p>
              <p>
                Platter sends the project ID to Modrinth to read release details once a day. The
                server owner and panel administrators see the result. Checks continue after you sign
                out and stop when you change the pack version. Platter never downloads or installs
                pack files during a check.
              </p>
              {inactive ? <p>An active server and owner are required.</p> : null}
              <div className="flex flex-wrap gap-2">
                <PageAction
                  className={action}
                  disabled={inactive || save.isPending}
                  onClick={() => {
                    if (review.pin)
                      update({ enabled: true, pin: review.pin, expectedRevision: review.revision });
                  }}
                >
                  Enable daily checks
                </PageAction>
                <PageAction
                  className={action}
                  variant="outline"
                  disabled={save.isPending}
                  onClick={() => {
                    setReview(null);
                    requestAnimationFrame(() => setup.current?.focus());
                  }}
                >
                  Cancel
                </PageAction>
              </div>
            </>
          ) : (
            <>
              <p role="status">
                {resultText(watch) ??
                  'Get a dashboard notice when a newer compatible release is available.'}
              </p>
              {enabled ? (
                <p className="text-footnote tabular">
                  {watch.checkedAt ? (
                    <>
                      Last attempt{' '}
                      <time dateTime={watch.checkedAt}>
                        {new Date(watch.checkedAt).toLocaleString()}
                      </time>
                      .{' '}
                    </>
                  ) : null}
                  {watch.nextCheckAt ? (
                    Date.parse(watch.nextCheckAt) <= Date.now() ? (
                      'Check queued.'
                    ) : (
                      <>
                        Next due{' '}
                        <time dateTime={watch.nextCheckAt}>
                          {new Date(watch.nextCheckAt).toLocaleString()}
                        </time>
                        .
                      </>
                    )
                  ) : null}
                </p>
              ) : inactive ? (
                <p>Setup requires an active server and owner.</p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {!enabled && !inactive ? (
                  <PageAction
                    ref={setup}
                    variant="outline"
                    className={action}
                    disabled={save.isPending}
                    onClick={() => setReview(watch)}
                  >
                    {paused ? 'Review daily checks' : 'Set up daily checks'}
                  </PageAction>
                ) : null}
                {enabled || paused ? (
                  <PageAction
                    variant="outline"
                    className={action}
                    disabled={save.isPending}
                    onClick={() => update({ enabled: false, expectedRevision: watch.revision })}
                  >
                    Stop daily checks
                  </PageAction>
                ) : null}
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
