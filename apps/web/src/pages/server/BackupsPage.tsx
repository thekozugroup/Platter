import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Backup, BackupStatus } from '@platter/shared';
import { formatBytes, formatCount, formatDuration, formatRelativeTime } from '@platter/shared';
import { Archive } from 'pixelarticons/react/Archive.js';
import { Download } from 'pixelarticons/react/Download.js';
import { Lock } from 'pixelarticons/react/Lock.js';
import { MoreVertical } from 'pixelarticons/react/MoreVertical.js';
import { Reload } from 'pixelarticons/react/Reload.js';
import { Unlock } from 'pixelarticons/react/Unlock.js';
import { BackupPack, backupPin } from '@/components/servers/backup-pack';
import { EmptyState } from '@/components/common/empty-state';
import { ErrorState } from '@/components/common/error-state';
import { PageBody } from '@/components/layout/page-header';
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
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  useBackups,
  useCreateBackup,
  useDeleteBackup,
  useDownloadBackup,
  useLockBackup,
  useRestoreBackup,
} from '@/hooks';
import { errorMessage } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';
import { SECTION_HEADING, useServerScope } from './ServerLayout';
import { AdvancedOnly } from '@/components/common/advanced-disclosure';
import { cn } from '@/lib/utils';

/**
 * Backups.
 *
 * The screen exists for one moment: the one where someone's world is broken and they need the
 * version from before. Two things follow from that.
 *
 * **Restore never asks "are you sure".** It spells out, in the dialog, exactly what happens to
 * the data that is on the volume right now — including that the server stops first, and that
 * the default merges rather than wipes. Getting that wrong costs a world.
 *
 * **An in-flight backup shows real numbers.** The API has no percentage to give — a `tar` of
 * an unknown-size tree cannot honestly report one — so this shows the phase and a live elapsed
 * clock instead of inventing a bar that creeps to 90% and stops. It also polls while anything
 * is moving, so "Completed" appears on its own rather than after a manual refresh.
 */

const ACTION = 'h-11 rounded-button px-4 text-subhead font-medium';

/** How often to re-read the list while a backup is building or restoring. */
const ACTIVE_POLL_MS = 3000;

const IN_FLIGHT: readonly BackupStatus[] = ['pending', 'running', 'restoring'];

const STATUS_COPY: Record<BackupStatus, { label: string; hint: string }> = {
  pending: { label: 'Queued', hint: 'Waiting for a backup slot.' },
  running: { label: 'Archiving', hint: 'Reading the volume and writing a compressed archive.' },
  completed: {
    label: 'Ready',
    hint: 'Ready to download. Platter checks the archive again before restoring.',
  },
  failed: { label: 'Failed', hint: 'The archive was not written. Nothing on the volume changed.' },
  restoring: { label: 'Restoring', hint: 'Unpacking this archive back onto the volume.' },
};

/**
 * The dot carries the tone; the word does not.
 *
 * This used to paint the label itself — `text-warning` at 12px measures 3.77:1 on the
 * surface and `text-success` 3.31:1, both under AA — and it is the only place a backup's
 * state is written, so the reading of it was the part failing. Same rule the shared
 * `StatusCapsule` documents; this is a bare row rather than a pill, so it borrows the rule
 * rather than the component.
 */
const DOT_TONE: Record<BackupStatus, string> = {
  pending: 'bg-warning-dot',
  running: 'bg-warning-dot status-pulse',
  completed: 'bg-success-dot',
  failed: 'bg-danger-dot ring-2 ring-danger/30',
  restoring: 'bg-warning-dot status-pulse',
};

// ---------------------------------------------------------------------------------------

/** A clock that ticks once a second, only while something is actually running. */
function useElapsedSeconds(since: string, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const started = new Date(since).getTime();
  if (Number.isNaN(started)) return 0;
  return Math.max(0, Math.floor((now - started) / 1000));
}

// ---------------------------------------------------------------------------------------

export function BackupsPage() {
  const { server } = useServerScope();
  const queryClient = useQueryClient();

  const backups = useBackups(server.id);
  const create = useCreateBackup(server.id);
  const lock = useLockBackup(server.id);
  const remove = useDeleteBackup(server.id);
  const download = useDownloadBackup(server.id);
  const restore = useRestoreBackup(server.id);

  const [name, setName] = useState('');
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const [deleting, setDeleting] = useState<Backup | null>(null);

  const rows = useMemo(
    () =>
      [...(backups.data?.data ?? [])].sort(
        (left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
      ),
    [backups.data],
  );

  const active = rows.filter((backup) => IN_FLIGHT.includes(backup.status));

  /*
   * `useBackups` has no interval of its own — polling every list in the app forever would be
   * wasteful — so the page drives it, and only while something is in flight. Invalidating
   * rather than refetching keeps every other consumer of this key in step.
   */
  const activeCount = active.length;
  useEffect(() => {
    if (activeCount === 0) return;
    const timer = window.setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups.all(server.id) });
    }, ACTIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [activeCount, queryClient, server.id]);

  const totalBytes = rows.reduce((sum, backup) => sum + (backup.sizeBytes ?? 0), 0);

  return (
    <PageBody className="flex flex-col gap-8">
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 className={SECTION_HEADING}>Backups</h2>
          <p className="max-w-prose text-subhead text-label-secondary">
            {server.status === 'running'
              ? 'The server is running. A live backup may miss recent saves. Stop the server before backing up for an update.'
              : 'Back up the world, mods and settings before you update.'}{' '}
            Restoring files leaves the configured pack version and panel settings unchanged.
          </p>
        </div>

        <form
          className="flex flex-wrap items-end gap-3"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate(
              { name: name.trim() || undefined, ignore: [], locked: false },
              {
                onSuccess: () => {
                  setName('');
                  toast.create({
                    title: 'Backup started',
                    description: 'It builds in the background. This list updates automatically.',
                    type: 'success',
                  });
                },
                onError: (cause: unknown) =>
                  toast.create({
                    title: 'Could not start the backup',
                    description: errorMessage(cause),
                    type: 'error',
                  }),
              },
            );
          }}
        >
          <Field className="max-w-xs flex-1 basis-56">
            <FieldLabel>Name</FieldLabel>
            <Input
              className="h-11"
              maxLength={80}
              name="backupName"
              onChange={(event) => setName(event.target.value)}
              placeholder="Before the 1.21 update"
              value={name}
            />
            <FieldHelper>Optional. Defaults to the time the backup was taken.</FieldHelper>
          </Field>
          <Button
            {...(server.status === 'deleting' ? { 'aria-describedby': 'backup-create-hint' } : {})}
            className="h-11 rounded-button px-5 text-subhead font-medium"
            disabled={server.status === 'deleting'}
            isLoading={create.isPending}
            size="lg"
            type="submit"
          >
            <Archive aria-hidden />
            Take a backup
          </Button>
          {server.status === 'deleting' ? (
            <p className="text-caption text-label-tertiary" id="backup-create-hint">
              Backups are unavailable while this server is being deleted.
            </p>
          ) : null}
        </form>
      </section>

      <section className="flex flex-col gap-3">
        {backups.isPending ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-20 rounded-md" />
            <Skeleton className="h-20 rounded-md" />
            <span className="sr-only" role="status">
              Loading backups.
            </span>
          </div>
        ) : null}

        {backups.isError ? (
          <ErrorState
            error={backups.error}
            onRetry={() => void backups.refetch()}
            title="Could not list the backups"
            variant="inline"
          />
        ) : null}

        {backups.isSuccess && rows.length === 0 ? (
          <EmptyState
            description="A backup archives the entire data volume — world, configuration, mods and plugins — for later restore. Take one before every update."
            icon={<Archive />}
            size="sm"
            title="No backups yet"
          />
        ) : null}

        {rows.length > 0 ? (
          <>
            <ul className="flex flex-col divide-y divide-separator border-y border-separator">
              {rows.map((backup) => (
                <BackupRow
                  backup={backup}
                  downloadPending={download.isPending && download.variables === backup.id}
                  key={backup.id}
                  lockPending={lock.isPending && lock.variables?.backupId === backup.id}
                  onDelete={() => setDeleting(backup)}
                  onDownload={() =>
                    download.mutate(backup.id, {
                      onError: (cause: unknown) =>
                        toast.create({
                          title: 'Could not download the backup',
                          description: errorMessage(cause),
                          type: 'error',
                        }),
                    })
                  }
                  onRestore={() => setRestoring(backup)}
                  onToggleLock={() =>
                    lock.mutate(
                      { backupId: backup.id, locked: !backup.locked },
                      {
                        onError: (cause: unknown) =>
                          toast.create({
                            title: 'Could not change the lock',
                            description: errorMessage(cause),
                            type: 'error',
                          }),
                      },
                    )
                  }
                  serverBusy={server.status === 'deleting'}
                  restoring={restore.isPending || active.some((row) => row.status === 'restoring')}
                />
              ))}
            </ul>

            <p className="tabular font-mono text-caption text-label-tertiary">
              {formatCount(rows.length, 'backup')}
              {totalBytes > 0 ? ` · ${formatBytes(totalBytes)} on disk` : null}
              {rows.some((backup) => backup.locked)
                ? ` · ${rows.filter((backup) => backup.locked).length} locked against rotation`
                : null}
            </p>
          </>
        ) : null}
      </section>

      <RestoreDialog
        backup={restoring}
        isPending={restore.isPending}
        onClose={() => setRestoring(null)}
        onConfirm={(truncate) => {
          if (!restoring) return;
          restore.mutate(
            { backupId: restoring.id, truncate },
            {
              onSuccess: (result) => {
                setRestoring(null);
                toast.create({
                  title: `Restored ${restoring.name}`,
                  description:
                    result.warning ??
                    (backupPin(restoring)
                      ? 'Review the configured pack version and restored files before starting the server.'
                      : result.stoppedServer
                        ? 'The server was stopped for the restore. Start it again manually.'
                        : 'Check the restored files before starting the server.'),
                  type: result.warning ? 'warning' : 'success',
                });
              },
              onError: (cause: unknown) =>
                toast.create({
                  title: 'Could not confirm the restore',
                  description:
                    errorMessage(cause) + ' Check the server and backup status before retrying.',
                  type: 'error',
                }),
            },
          );
        }}
        serverName={server.name}
      />

      <DeleteDialog
        backup={deleting}
        isPending={remove.isPending}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return;
          remove.mutate(deleting.id, {
            onSuccess: () => {
              setDeleting(null);
              toast.create({ title: `Deleted ${deleting.name}`, type: 'success' });
            },
            onError: (cause: unknown) =>
              toast.create({
                title: 'Could not delete the backup',
                description: errorMessage(cause),
                type: 'error',
              }),
          });
        }}
      />
    </PageBody>
  );
}

// ---------------------------------------------------------------------------------------

interface BackupRowProps {
  backup: Backup;
  serverBusy: boolean;
  restoring: boolean;
  lockPending: boolean;
  downloadPending: boolean;
  onToggleLock: () => void;
  onDownload: () => void;
  onRestore: () => void;
  onDelete: () => void;
}

function BackupRow({
  backup,
  serverBusy,
  restoring,
  lockPending,
  downloadPending,
  onToggleLock,
  onDownload,
  onRestore,
  onDelete,
}: BackupRowProps) {
  const { server } = useServerScope();
  const inFlight = IN_FLIGHT.includes(backup.status);
  const elapsed = useElapsedSeconds(backup.createdAt, inFlight);
  const copy = STATUS_COPY[backup.status];

  const lockReason = backup.locked
    ? 'This backup is locked. Unlock it before it can be deleted or rotated out.'
    : null;
  const restoreReason =
    backup.status !== 'completed'
      ? `Only a finished backup can be restored. This one is ${copy.label.toLowerCase()}.`
      : serverBusy
        ? 'Restore is unavailable while this server is being deleted.'
        : null;

  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-3 py-4">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className="min-w-0 truncate text-subhead font-medium text-label"
            title={backup.name}
          >
            {backup.name}
          </span>
          {backup.locked ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex items-center gap-1 rounded-pill border border-pill-border bg-pill px-2 py-0.5 text-caption-2 font-medium text-label-secondary">
                  <Lock aria-hidden className="size-3" />
                  Locked
                </span>
              </TooltipTrigger>
              <TooltipContent>{lockReason}</TooltipContent>
            </Tooltip>
          ) : null}
          {backup.automatic ? (
            <span className="rounded-pill border border-pill-border bg-pill px-2 py-0.5 text-caption-2 font-medium text-label-tertiary">
              From a schedule
            </span>
          ) : null}
        </div>

        <p className="tabular flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-caption text-label-tertiary">
          <span className="inline-flex items-center gap-1.5 text-label-secondary">
            <span aria-hidden className={cn('size-2 rounded-full', DOT_TONE[backup.status])} />
            {copy.label}
          </span>
          <span aria-hidden>·</span>
          <time dateTime={backup.createdAt} title={new Date(backup.createdAt).toLocaleString()}>
            {formatRelativeTime(backup.createdAt)}
          </time>
          {backup.sizeBytes !== null ? (
            <>
              <span aria-hidden>·</span>
              <span>{formatBytes(backup.sizeBytes)}</span>
            </>
          ) : null}
        </p>

        <BackupPack server={server} backup={backup} busy={restoring} />

        {inFlight ? (
          <div className="flex max-w-md flex-col gap-1.5">
            {/*
              Indeterminate on purpose. `tar` over a tree of unknown size cannot report a
              percentage, and a bar that pretends otherwise is the lie this product avoids —
              so the honest signal is the phase plus a clock that is visibly moving.
            */}
            <Progress
              aria-label={`${backup.name}: ${copy.label.toLowerCase()}`}
              className="gap-0"
              indeterminate
            />
            <p aria-live="polite" className="text-caption text-label-secondary" role="status">
              {copy.hint}{' '}
              <span className="tabular font-mono">{formatDuration(elapsed)} elapsed.</span>
            </p>
          </div>
        ) : null}

        {backup.error ? (
          <p className="max-w-prose text-caption text-danger">
            {backup.status === 'completed' ? 'Backup saved with a warning. ' : ''}
            {backup.error}
          </p>
        ) : null}

        {/*
          Advanced only: a truncated hex digest is vocabulary, not information, for someone
          who wants their world back. The row already says "Ready" and the restore dialog
          repeats that the archive is checked, so nothing here goes unexplained without it.
        */}
        {backup.status === 'completed' && backup.checksum ? (
          <AdvancedOnly>
            <p className="font-mono text-caption-2 text-label-quaternary">
              SHA-256 {backup.checksum.slice(0, 16)}… — verified before any restore.
            </p>
          </AdvancedOnly>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {restoreReason ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                aria-label={`Restore — unavailable. ${restoreReason}`}
                className="inline-flex"
                tabIndex={0}
              >
                <span aria-hidden className="contents">
                  <Button className={ACTION} disabled variant="outline">
                    <Reload aria-hidden />
                    Restore
                  </Button>
                </span>
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-64 text-pretty">{restoreReason}</TooltipContent>
          </Tooltip>
        ) : (
          <Button className={ACTION} onClick={onRestore} variant="outline">
            <Reload aria-hidden />
            Restore
          </Button>
        )}

        <Menu>
          <MenuTrigger asChild>
            <Button
              aria-label={`More actions for ${backup.name}`}
              className="hit-target size-11 text-label-tertiary hover:text-label"
              size="icon-lg"
              variant="ghost"
            >
              <MoreVertical aria-hidden />
            </Button>
          </MenuTrigger>
          <MenuContent className="w-60">
            <MenuItem
              disabled={backup.status !== 'completed' || downloadPending}
              onClick={onDownload}
              value="download"
            >
              <Download aria-hidden />
              {backup.status === 'completed'
                ? downloadPending
                  ? 'Preparing the download…'
                  : 'Download the archive'
                : 'Download (not finished yet)'}
            </MenuItem>
            <MenuItem disabled={lockPending} onClick={onToggleLock} value="lock">
              {backup.locked ? <Unlock aria-hidden /> : <Lock aria-hidden />}
              {backup.locked ? 'Unlock' : 'Lock against rotation'}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              disabled={backup.locked || backup.status === 'restoring'}
              onClick={onDelete}
              value="delete"
              variant="destructive"
            >
              {/*
                A disabled control always says why. Locked was covered and mid-restore was
                not, so the item greyed out during the one operation where somebody is most
                likely to be clicking around waiting for something to finish.
              */}
              {backup.locked
                ? 'Delete (unlock it first)'
                : backup.status === 'restoring'
                  ? 'Delete (restoring from it)'
                  : 'Delete backup'}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------------------

function RestoreDialog({
  backup,
  serverName,
  isPending,
  onClose,
  onConfirm,
}: {
  backup: Backup | null;
  serverName: string;
  isPending: boolean;
  onClose: () => void;
  onConfirm: (truncate: boolean) => void;
}) {
  const [truncate, setTruncate] = useState(false);
  const { server } = useServerScope();
  const pin =
    server.permissions.includes('backups.read') && server.id === backup?.serverId
      ? backupPin(backup)
      : null;
  useEffect(() => setTruncate(false), [backup]);

  return (
    <AlertDialog onOpenChange={({ open }) => (open ? undefined : onClose())} open={backup !== null}>
      <AlertDialogContent size="md">
        <AlertDialogHeader>
          <AlertDialogTitle className="font-sans text-title-3 font-semibold wrap-anywhere">
            Restore “{backup?.name}” to {serverName}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {backup ? (
              <>
                This archive was taken {formatRelativeTime(backup.createdAt)}
                {backup.sizeBytes !== null ? ` and holds ${formatBytes(backup.sizeBytes)}` : ''}.
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <AlertDialogBody
          tabIndex={0}
          role="region"
          aria-label="Restore details"
          className="flex flex-col gap-4 text-subhead text-label-secondary wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
        >
          <ol className="flex list-decimal flex-col gap-2 ps-5">
            <li>
              <strong className="font-medium text-label">{serverName} is stopped</strong> if it is
              running. Players are disconnected without warning.
            </li>
            <li>
              Platter verifies the archive and prepares the restored files in a separate directory.
              It needs enough free space for this copy. Files with matching paths are replaced when
              the restore finishes.
            </li>
            <li>
              The server stays stopped. Restoring files leaves the configured pack version
              unchanged. Check it before starting the server.
            </li>
          </ol>

          {pin ? (
            <p>
              At backup time, Modrinth <span className="font-mono">{pin.project}</span> was
              configured for version{' '}
              <strong className="font-mono font-medium text-label">{pin.version}</strong>. The
              installed version may differ.
            </p>
          ) : null}

          <div className="flex flex-col gap-3 rounded-md border border-separator-strong p-3">
            <div className="flex items-start gap-3">
              <Checkbox
                aria-describedby="restore-truncate-help"
                checked={truncate}
                className="hit-target mt-0.5"
                id="restore-truncate"
                onCheckedChange={({ checked }) => setTruncate(checked === true)}
              />
              <div className="flex flex-col gap-1">
                <label className="text-subhead font-medium text-label" htmlFor="restore-truncate">
                  Replace all server files
                </label>
                <p className="text-caption text-label-secondary" id="restore-truncate-help">
                  {truncate
                    ? 'Use only the files in this backup.'
                    : 'By default, the restore keeps files added since this backup.'}
                </p>
              </div>
            </div>
          </div>

          {truncate ? (
            <p
              className="rounded-sm border border-danger/25 bg-danger-subtle px-3 py-2 text-subhead text-danger"
              role="alert"
            >
              Replacing all files removes worlds, mods and settings added since {backup?.name}. Take
              a new backup first if you may need them.
            </p>
          ) : null}
        </AlertDialogBody>

        <AlertDialogFooter>
          <AlertDialogCancel className={ACTION}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className={cn(ACTION, 'h-auto min-h-11 py-2 whitespace-normal')}
            isLoading={isPending}
            onClick={() => onConfirm(truncate)}
            variant="destructive"
          >
            {truncate ? 'Replace files and restore' : 'Stop the server and restore'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DeleteDialog({
  backup,
  isPending,
  onClose,
  onConfirm,
}: {
  backup: Backup | null;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog onOpenChange={({ open }) => (open ? undefined : onClose())} open={backup !== null}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="font-sans text-title-3 font-semibold">
            Delete {backup?.name}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {backup ? (
              <>
                Taken {formatRelativeTime(backup.createdAt)}
                {backup.sizeBytes !== null ? `, ${formatBytes(backup.sizeBytes)}` : ''}. The archive
                is removed from disk and cannot be restored afterwards.
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogBody className="text-subhead text-label-secondary">
          The server’s current files are untouched. This removes only the archive.
        </AlertDialogBody>
        <AlertDialogFooter>
          <AlertDialogCancel className={ACTION}>Keep it</AlertDialogCancel>
          <AlertDialogAction
            className={ACTION}
            isLoading={isPending}
            onClick={onConfirm}
            variant="destructive"
          >
            Delete backup
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
