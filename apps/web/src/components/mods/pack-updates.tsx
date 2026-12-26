import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  canPerformPowerAction,
  parseModrinthReference,
  requiresJava25,
  type ModpackDetail,
  type Server,
} from '@platter/shared';
import { ErrorState } from '@/components/common/error-state';
import { PageAction, pageActionClass } from '@/components/layout/page-header';
import { ModIcon } from '@/components/mods/mod-card';
import { PackVersion, packTarget, packLoaderName } from '@/components/mods/pack-version';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import {
  isBackupActive,
  useBackups,
  useCreateBackup,
  useModpackVersions,
  usePinModpack,
  useServerModpack,
} from '@/hooks';
import { errorMessage } from '@/lib/api-client';

function comparison(detail: ModpackDetail, pinned: boolean) {
  if (!detail.versions.length && !detail.update)
    return 'No compatible versions found. Check the pack’s Minecraft version and loader on Modrinth.';
  if (!detail.current)
    return pinned
      ? 'Modrinth could not match the configured version. Check the target carefully before pinning.'
      : 'This server has no pinned version. Choose one to keep the same build across starts.';
  if (detail.update) return `A newer stable release is available · ${detail.update.versionNumber}`;
  return 'No newer stable release matches this Minecraft version and loader.';
}

/** Only a backup requested in this review can count as its completed backup. */
function useReviewBackup(server: Server, reviewing: boolean) {
  const permitted =
    server.permissions.includes('backups.create') && server.permissions.includes('backups.read');
  const list = useBackups(server.id, { enabled: reviewing && permitted, pollActive: true });
  const create = useCreateBackup(server.id);
  const rows = list.data?.data ?? [];
  const requested = create.data && rows.find((row) => row.id === create.data.id);
  const active = rows.find(isBackupActive);
  const busy = create.isPending || !!active;
  const failed =
    create.isError || requested?.status === 'failed' || (create.isSuccess && !requested);
  const completed = requested?.status === 'completed';
  const checking = list.isPending || list.isFetching || list.isPaused;
  const blocked = permitted
    ? busy || checking || (!create.isIdle && (!completed || list.isError))
    : !create.isIdle;

  function takeBackup() {
    if (!permitted || !list.isSuccess || list.isFetching || busy || completed) return;
    create.mutate({ name: 'Before a Modrinth pack change', locked: false, ignore: [] });
  }

  let message = '';
  if (!permitted) {
    if (blocked) message = 'Ask an operator with backup access to verify the backup.';
  } else if (list.isError) message = 'Could not check the backup status.';
  else if (checking && !busy) message = 'Checking backups…';
  else if (busy)
    message =
      active?.status === 'restoring'
        ? 'A restore is in progress. Wait until it finishes.'
        : 'A backup is in progress. Wait until it finishes.';
  else if (create.isError) message = `Could not start the backup. ${errorMessage(create.error)}`;
  else if (failed)
    message = requested
      ? 'The backup failed. Try taking another backup.'
      : 'The requested backup is missing. Take another backup.';
  else if (completed) {
    const when = new Date(requested.completedAt ?? requested.createdAt).toLocaleString();
    message = requested.error
      ? `Backup completed ${when} with a warning. ${requested.error}`
      : `Backup completed ${when}.`;
  }

  return {
    blocked,
    starting: create.isPending,
    message,
    takeBackup,
    failed,
    list,
    showAction: permitted && (!completed || list.isError),
    disabled: !list.isSuccess || checking || busy || completed,
    resetFinished() {
      if (completed || failed) create.reset();
    },
    reset: create.reset,
  };
}

export function PackUpdates({ server }: { server: Server }) {
  // Never carry a selection, dialog or backup request between servers.
  return <ServerPackUpdates key={server.id} server={server} />;
}

function ServerPackUpdates({ server }: { server: Server }) {
  const artwork = useServerModpack(server.id);
  const check = useModpackVersions(server);
  const pin = usePinModpack(server);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  const backup = useReviewBackup(server, review);
  const checkButton = useRef<HTMLButtonElement>(null);
  const backupStatus = useRef<HTMLParagraphElement>(null);
  // Focus after the mutation has rendered its status and disabled the launch button.
  useEffect(() => {
    if (backup.starting) backupStatus.current?.focus();
  }, [backup.starting]);

  const { MODRINTH_MODPACK, MODRINTH_VERSION, VERSION, MODRINTH_LOADER } = server.variables;
  const detail = check.isSuccess && !check.isFetching ? check.data : null;
  const project = detail?.project ?? artwork.data?.modpack;
  const ref = parseModrinthReference(MODRINTH_MODPACK ?? '');
  const pinLabel = MODRINTH_VERSION?.trim() || ref?.version;
  const configured = detail?.current?.versionNumber || pinLabel || 'Unpinned';
  const title = project?.title || ref?.ref || 'Modrinth';
  const canPin =
    server.permissions.includes('server.update') && server.permissions.includes('files.write');
  const idle = canPerformPowerAction(server.status, 'start');
  const alternatives =
    detail?.versions.filter((item) => item.id !== (detail.current?.id ?? pinLabel)) ?? [];
  // Refresh metadata for an explicit choice without substituting a different build.
  const chosen = packTarget(
    targetId === null
      ? (detail?.update ?? null)
      : (alternatives.find((item) => item.id === targetId) ?? null),
  );
  const { version, loader, gameVersion } = chosen;
  const duplicateNumber = version && detail?.current?.versionNumber === version.versionNumber;
  const isUpdate = version && detail?.update?.id === version.id;
  const older =
    version &&
    detail?.current &&
    Date.parse(version.datePublished) < Date.parse(detail.current.datePublished);
  const blocker = !idle
    ? 'Stop the server before changing the pack version.'
    : !version
      ? targetId
        ? 'Your previous choice is no longer available. Choose another version.'
        : 'Choose a target version to review the change.'
      : !loader || !gameVersion
        ? 'This build needs a single Minecraft version and loader. Choose another version.'
        : null;

  const { isSuccess, reset } = pin;
  useEffect(() => {
    // A start ends the instruction to start, even if the game stops again later.
    if (isSuccess && !idle) reset();
  }, [idle, isSuccess, reset]);

  function refresh() {
    if (check.isFetching || pin.isPending) return;
    setReview(false);
    backup.resetFinished();
    pin.reset();
    void check.refetch();
  }

  function save() {
    if (!detail || !version || !loader || blocker || backup.blocked || !canPin || pin.isPending)
      return;
    pin.mutate(
      { projectId: detail.project.id, versionId: version.id, gameVersion, loader },
      {
        onSuccess: () => {
          setTargetId(null);
          backup.reset();
        },
        onSettled: () => {
          setReview(false);
          requestAnimationFrame(() => checkButton.current?.focus());
        },
      },
    );
  }
  return (
    <section
      aria-labelledby="pack-heading"
      className="flex max-w-2xl min-w-0 flex-col gap-4 wrap-anywhere"
    >
      <h2 className="text-title-2 text-label" id="pack-heading">
        Modrinth pack
      </h2>
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex min-w-0 flex-auto flex-wrap items-center gap-4">
          <ModIcon iconUrl={project?.iconUrl ?? null} title={title} size="lg" />
          <div className="min-w-0 flex-1 basis-48">
            <h3 className="font-sans text-title-3 font-semibold text-label">{title}</h3>
            <p className="text-subhead text-label-secondary tabular">
              Configured · {configured}
              {VERSION && VERSION !== 'LATEST' ? ` · Minecraft ${VERSION}` : ''}
              {MODRINTH_LOADER ? ` · ${packLoaderName(MODRINTH_LOADER)}` : ''}
              {requiresJava25(VERSION ?? '') ? ' · Java 25 required' : ''}
            </p>
          </div>
        </div>
        <PageAction
          ref={checkButton}
          isLoading={check.isFetching}
          disabled={pin.isPending}
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
          variant="outline"
          onClick={refresh}
        >
          Check for pack updates
        </PageAction>
      </div>
      <div role="status" className="max-w-prose text-subhead text-label-secondary">
        {check.isFetching
          ? 'Checking Modrinth for compatible versions…'
          : pin.isSuccess && idle && pin.variables.versionId === MODRINTH_VERSION
            ? 'Version pinned. Start the server to apply it, then check the console for installation progress.'
            : detail
              ? comparison(detail, !!pinLabel)
              : null}
      </div>
      {check.isError ? (
        <ErrorState
          variant="inline"
          error={check.error}
          title="Could not check pack versions"
          recovery="Check Modrinth again before changing the pack version."
          onRetry={refresh}
        />
      ) : null}
      {pin.isError ? (
        <p className="text-subhead text-danger" role="alert">
          {errorMessage(pin.error)} Check for pack updates again before retrying.
        </p>
      ) : null}
      {detail && detail.versions.length > 0 && !pin.isError && !pin.isSuccess ? (
        <div className="flex min-w-0 flex-col gap-4 border-t border-separator pt-4">
          {!canPin ? (
            <p className="text-subhead text-label-secondary">
              Changing the pack requires permission to update the server and write files.
            </p>
          ) : alternatives.length === 0 ? (
            <p className="text-subhead text-label-secondary">
              There are no other compatible versions to choose from.
            </p>
          ) : (
            <>
              <PackVersion
                label="Target version"
                projectTitle={title}
                versions={alternatives}
                target={chosen}
                onChange={(next) => {
                  backup.resetFinished();
                  setTargetId(next.version?.id ?? null);
                }}
              />
              {version ? (
                <a
                  className="inline-flex min-h-11 items-center self-start text-subhead text-label-secondary underline underline-offset-4"
                  href={`${detail.project.url}/version/${version.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View this version on Modrinth
                </a>
              ) : null}
              <p className="max-w-prose text-subhead text-label-secondary">
                Back up the world before changing versions. The server applies the pack on its next
                start.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <AlertDialog
                  open={review}
                  onOpenChange={({ open }) => {
                    if (pin.isPending) return;
                    if (!open) backup.resetFinished();
                    setReview(open);
                  }}
                >
                  <AlertDialogTrigger asChild>
                    <PageAction
                      className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
                      disabled={!!blocker}
                      aria-describedby={blocker ? 'pack-blocker' : undefined}
                    >
                      {isUpdate ? 'Review update' : 'Review change'}
                    </PageAction>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle className="font-sans text-title-3 font-semibold">
                        Change pack version?
                      </AlertDialogTitle>
                    </AlertDialogHeader>
                    <AlertDialogBody
                      tabIndex={0}
                      role="region"
                      aria-label="Version change details"
                      className="focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
                    >
                      <div className="flex flex-col gap-3 text-subhead text-label-secondary wrap-anywhere">
                        <AlertDialogDescription className="text-subhead text-label">
                          Make a backup first. Changing mods can remove blocks and items from the
                          world.
                        </AlertDialogDescription>
                        {older ? (
                          <p>
                            This is an older build. Worlds saved by newer versions may no longer
                            load.
                          </p>
                        ) : null}
                        <p>
                          The server will install this pack the next time you start it. Players
                          should switch to the same version.
                        </p>
                        <div>
                          <p className="font-medium text-label">{server.name}</p>
                          <p>
                            {title} · {configured}
                            {duplicateNumber ? ` (ID ${detail.current?.id})` : ''} →{' '}
                            {version?.versionNumber}
                          </p>
                          <p>
                            Minecraft {gameVersion} · {packLoaderName(loader)} ·{' '}
                            {version?.versionType === 'release' ? 'Stable' : version?.versionType} ·
                            ID {version?.id}
                            {requiresJava25(gameVersion) ? ' · Java 25 required' : ''}
                          </p>
                        </div>
                        <div className="flex flex-col items-start gap-2">
                          <p>
                            Backups save files only. To roll back, restore the backup and pin the
                            previous pack version before starting the server.
                          </p>
                          <p
                            id="backup-status"
                            role="status"
                            ref={backupStatus}
                            tabIndex={-1}
                            className="empty:hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          >
                            {backup.message}
                          </p>
                          {backup.showAction ? (
                            backup.list.isError ? (
                              <PageAction
                                className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
                                variant="outline"
                                disabled={backup.list.isFetching}
                                onClick={() => void backup.list.refetch()}
                              >
                                Check backup status
                              </PageAction>
                            ) : (
                              <PageAction
                                className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
                                variant="outline"
                                disabled={!!blocker || pin.isPending || backup.disabled}
                                onClick={backup.takeBackup}
                              >
                                {backup.failed ? 'Retry backup' : 'Take a backup'}
                              </PageAction>
                            )
                          ) : null}
                        </div>
                        {blocker ? <p role="alert">{blocker}</p> : null}
                      </div>
                    </AlertDialogBody>
                    <AlertDialogFooter>
                      <AlertDialogCancel className={pageActionClass} disabled={pin.isPending}>
                        Cancel
                      </AlertDialogCancel>
                      <AlertDialogAction
                        className={pageActionClass}
                        disabled={!!blocker || backup.blocked || pin.isPending}
                        aria-describedby={backup.blocked ? 'backup-status' : undefined}
                        isLoading={pin.isPending}
                        onClick={save}
                      >
                        Pin version
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
                {server.permissions.includes('backups.read') ? (
                  <Link
                    className="inline-flex min-h-11 items-center text-subhead text-label-secondary underline underline-offset-4"
                    to={`/servers/${server.id}/backups`}
                  >
                    Open backups
                  </Link>
                ) : null}
                {blocker ? (
                  <p id="pack-blocker" className="text-subhead text-label-secondary">
                    {blocker}
                  </p>
                ) : null}
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
