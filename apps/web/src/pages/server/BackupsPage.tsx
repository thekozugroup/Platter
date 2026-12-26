import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Backup, BackupStatus } from '@platter/shared';
import { formatBytes, formatCount, formatDuration, formatRelativeTime } from '@platter/shared';
import { Archive } from 'pixelarticons/react/Archive.js';
import { Download } from 'pixelarticons/react/Download.js';
import { Lock } from 'pixelarticons/react/Lock.js';
import { MoreVertical } from 'pixelarticons/react/MoreVertical.js';
import { Shield } from 'pixelarticons/react/Shield.js';
import { Reload } from 'pixelarticons/react/Reload.js';
import { Unlock } from 'pixelarticons/react/Unlock.js';
import { BackupStorageCheck } from '@/components/servers/backup-storage';
import { WorldVersionCheck } from '@/components/servers/world-version';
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
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { checkboxVariants } from '@/components/ui/checkbox';
import { Check } from 'pixelarticons/react/Check.js';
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
import { canVerify, useBackupVerification } from '@/hooks/use-backup-verification';
import { errorMessage } from '@/lib/api-client.js';
import { SECTION_HEADING, useServerScope } from './ServerLayout';
import { CopyBlock } from '@/components/common/copy-field';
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

const ACTION =
  'h-auto min-h-11 max-w-full rounded-button px-4 py-2 text-subhead font-medium whitespace-normal wrap-anywhere';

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
  return <ServerBackups key={server.id} />;
}

function ServerBackups() {
  const { server } = useServerScope();
  const canRead = server.permissions.includes('backups.read');
  const canCreate = server.permissions.includes('backups.create');
  const canRestore = canRead && server.permissions.includes('backups.restore');
  const canDelete = canRead && server.permissions.includes('backups.delete');

  const backups = useBackups(server.id, { enabled: canRead, pollActive: true });
  const create = useCreateBackup(server.id);
  const lock = useLockBackup(server.id);
  const remove = useDeleteBackup(server.id);
  const restore = useRestoreBackup(server.id);

  const [name, setName] = useState('');
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [restoredId, setRestoredId] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const restoredNote = useRef<HTMLParagraphElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const returnToRestored = useRef(false);
  // Mutation observers publish pending state asynchronously. Also guard an
  // immediate second Enter or touch before the button can become disabled.
  const submitting = useRef({ create: false, restore: false, delete: false });

  const rows = useMemo(
    () =>
      canRead && backups.isSuccess
        ? backups.data.data
            .filter((row) => row.serverId === server.id)
            .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
        : [],
    [canRead, backups.isSuccess, backups.data, server.id],
  );

  const verification = useBackupVerification(rows);
  const download = useDownloadBackup(rows);

  // Rotation can remove a newer restore. Only compare the visible archives.
  const justRestored = rows.find((row) => row.id === restoredId);
  const jumpTarget =
    justRestored ??
    rows.reduce<Backup | undefined>(
      (latest, row) =>
        row.lastRestoredAt &&
        (!latest?.lastRestoredAt ||
          Date.parse(row.lastRestoredAt) > Date.parse(latest.lastRestoredAt))
          ? row
          : latest,
      undefined,
    );
  const busy = rows.some((row) => IN_FLIGHT.includes(row.status));
  const restoring = restore.isPending || rows.some((row) => row.status === 'restoring');
  const createReason =
    busy || restoring
      ? 'Wait for the current backup or restore to finish.'
      : !['running', 'offline', 'crashed', 'install_failed', 'suspended', 'provisioning'].includes(
            server.status,
          )
        ? 'Wait for the server operation to finish before taking a backup.'
        : null;
  const restoreReason =
    busy || restoring || create.isPending
      ? 'Wait for the current backup or restore to finish.'
      : !['running', 'offline', 'crashed', 'install_failed'].includes(server.status)
        ? 'Restore requires a running, stopped or failed server.'
        : null;

  // Never confirm a stale row after a refetch, permission change or server switch.
  const restoreTarget =
    canRestore && (restore.isPending || !restoreReason)
      ? rows.find(
          (row) => row.id === restoreId && (row.status === 'completed' || restore.isPending),
        )
      : null;
  const deleteTarget = canDelete
    ? rows.find((row) => row.id === deleteId && !row.locked && !IN_FLIGHT.includes(row.status))
    : null;
  useEffect(() => {
    if (!restoreTarget) setRestoreId(null);
    if (!deleteTarget) setDeleteId(null);
    if (!canRead) setRestoredId(null);
  }, [restoreTarget, deleteTarget, canRead]);

  const totalBytes = rows.reduce((sum, backup) => sum + (backup.sizeBytes ?? 0), 0);

  return (
    <PageBody className="flex flex-col gap-8">
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 ref={heading} tabIndex={-1} className={SECTION_HEADING}>
            Backups
          </h2>
          <p className="max-w-prose text-subhead text-label-secondary">
            {server.status === 'running'
              ? 'The server is running. A live backup may miss recent saves. Stop the server before backing up for an update.'
              : 'Back up the world, mods and settings before you update.'}{' '}
            Restoring files leaves the configured pack version and panel settings unchanged.
          </p>
        </div>

        {canCreate ? (
          <form
            className="max-w-lg"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (createReason || submitting.current.create || create.isPending) return;
              submitting.current.create = true;
              create.mutate(
                { name: name.trim() || undefined, ignore: [], locked: false },
                {
                  onSettled: () => {
                    submitting.current.create = false;
                  },
                  onSuccess: () => {
                    setName('');
                    toast.create({
                      title: 'Backup started',
                      description: canRead
                        ? 'It builds in the background. This list updates automatically.'
                        : 'The archive is being created in the background.',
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
            <Field className="grid min-w-0 grid-cols-1 gap-x-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <FieldLabel>Name</FieldLabel>
              <Input
                className="col-start-1 h-11 min-w-0"
                maxLength={80}
                name="backupName"
                onChange={(event) => setName(event.target.value)}
                placeholder="Before update"
                readOnly={create.isPending}
                value={name}
              />
              <FieldHelper className="col-start-1">
                Optional. Leave blank to use the date and time.
              </FieldHelper>
              <Button
                aria-describedby={createReason ? 'backup-create-hint' : undefined}
                className={cn(ACTION, 'sm:col-start-2 sm:row-start-2')}
                disabled={!!createReason || create.isPending}
                isLoading={create.isPending}
                size="lg"
                type="submit"
              >
                <Archive aria-hidden />
                Take a backup
              </Button>
            </Field>
            {createReason ? (
              <p className="mt-2 text-caption text-label-secondary" id="backup-create-hint">
                {createReason}
              </p>
            ) : null}
          </form>
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        {!canRead ? (
          <p className="text-subhead text-label-secondary">
            You need permission to view backups on this server.
          </p>
        ) : null}
        {canRead && backups.isPending ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-20 rounded-md" />
            <Skeleton className="h-20 rounded-md" />
            <span className="sr-only" role="status">
              Loading backups.
            </span>
          </div>
        ) : null}

        {canRead && backups.isError ? (
          <ErrorState
            error={backups.error}
            onRetry={() => void backups.refetch()}
            title="Could not list the backups"
            variant="inline"
          />
        ) : null}

        {canRead && backups.isSuccess ? (
          <BackupStorageCheck
            heading={heading}
            serverId={server.id}
            rows={rows}
            busy={busy || restoring || create.isPending || remove.isPending}
          />
        ) : null}

        {canRead && backups.isSuccess ? (
          <WorldVersionCheck
            server={server}
            restoring={restore.isPending}
            backups={rows}
            fallback={heading}
          />
        ) : null}

        {canRead && backups.isSuccess && rows.length === 0 ? (
          <EmptyState
            description="Backups save the world, configuration, mods and plugins for later restore."
            icon={<Archive />}
            size="sm"
            title="No backups yet"
          />
        ) : null}

        {rows.length > 0 ? (
          <>
            {rows.length > 5 && jumpTarget ? (
              <Button
                className={cn(ACTION, 'self-start')}
                variant="outline"
                onClick={() => restoredNote.current?.focus()}
              >
                {justRestored ? 'Show restored backup' : 'Show latest restore in this list'}
              </Button>
            ) : null}
            <ul className="flex flex-col divide-y divide-separator border-y border-separator">
              {rows.map((backup) => (
                <BackupRow
                  backup={
                    restore.isPending && restore.variables.backupId === backup.id
                      ? { ...backup, status: 'restoring' }
                      : backup
                  }
                  download={download}
                  key={backup.id}
                  verification={verification}
                  lockPending={lock.isPending && lock.variables?.backupId === backup.id}
                  restored={backup.id === restoredId}
                  note={backup.id === jumpTarget?.id ? restoredNote : null}
                  onDelete={() => setDeleteId(backup.id)}
                  onRestore={(button) => {
                    origin.current = button;
                    returnToRestored.current = false;
                    setRestoreId(backup.id);
                  }}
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
                  unavailable={restoreReason}
                  restoring={restoring}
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
        backup={restoreTarget ?? null}
        finalFocusEl={() => (returnToRestored.current ? restoredNote.current : origin.current)}
        isPending={restore.isPending}
        onClose={() => setRestoreId(null)}
        onConfirm={(truncate) => {
          if (!restoreTarget || restoreReason || submitting.current.restore) return;
          submitting.current.restore = true;
          // The trigger is replaced while the restore runs. Closing the dialog
          // early should return to the same row, without waiting for success.
          origin.current = origin.current?.closest('li') ?? null;
          setRestoredId(null);
          restore.mutate(
            { backupId: restoreTarget.id, truncate },
            {
              onSettled: () => {
                submitting.current.restore = false;
              },
              onSuccess: (result) => {
                returnToRestored.current = true;
                setRestoredId(restoreTarget.id);
                setRestoreId(null);
                toast.create({
                  title: `Restored ${restoreTarget.name}`,
                  description:
                    result.warning ??
                    (backupPin(restoreTarget)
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
        backup={deleteTarget ?? null}
        isPending={remove.isPending}
        onClose={() => setDeleteId(null)}
        onConfirm={() => {
          if (!deleteTarget || remove.isPending || submitting.current.delete) return;
          submitting.current.delete = true;
          remove.mutate(deleteTarget.id, {
            onSettled: () => {
              submitting.current.delete = false;
            },
            onSuccess: () => {
              setDeleteId(null);
              toast.create({ title: `Deleted ${deleteTarget.name}`, type: 'success' });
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
  verification: ReturnType<typeof useBackupVerification>;
  backup: Backup;
  unavailable: string | null;
  restored: boolean;
  note: React.RefObject<HTMLParagraphElement | null> | null;
  restoring: boolean;
  lockPending: boolean;
  download: ReturnType<typeof useDownloadBackup>;
  onToggleLock: () => void;
  onRestore: (button: HTMLButtonElement) => void;
  onDelete: () => void;
}

function BackupRow({
  backup,
  verification,
  unavailable,
  restored,
  note,
  restoring,
  lockPending,
  download,
  onToggleLock,
  onRestore,
  onDelete,
}: BackupRowProps) {
  const { server } = useServerScope();
  const descriptionId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const [showDetails, setShowDetails] = useState(false);
  // Progress belongs to this one row. A large archive need not update the rest of the list.
  const [progress, setProgress] = useState<{ bytes: number; total: number | null }>();
  const transfer = download.result(backup);
  const preparing = transfer === 'preparing';
  const check = verification.result(backup);
  const checking = check === 'pending';
  const invalidChecksum =
    backup.status === 'completed' && backup.checksum !== null && !canVerify(backup);
  // A completed check can remove Cancel while it still owns keyboard focus.
  const cancelRef = useCallback((button: HTMLButtonElement | null) => {
    if (button)
      return () => {
        if (document.activeElement !== button) return;
        // Wait until React resumes focus events so the menu also receives its focus.
        queueMicrotask(() => {
          if (document.activeElement === document.body) trigger.current?.focus();
        });
      };
  }, []);
  const canDelete = server.permissions.includes('backups.delete');
  const canRestore = server.permissions.includes('backups.restore');
  const inFlight = IN_FLIGHT.includes(backup.status);
  const showElapsed = inFlight && backup.status !== 'restoring';
  const elapsed = useElapsedSeconds(backup.createdAt, showElapsed);
  const copy = STATUS_COPY[backup.status];

  async function beginDownload() {
    setProgress(undefined);
    const result = await download.start(backup, (bytes, total) => setProgress({ bytes, total }));
    if (result === 'handoff') {
      setShowDetails(true);
      toast.create({
        title: 'Check your browser’s downloads for progress',
        description: canVerify(backup)
          ? 'Compare the saved file with the SHA-256 in Download details.'
          : 'This backup has no checksum. Keep the original until you check your copy.',
        type: 'info',
      });
    } else if (result && typeof result === 'object') {
      toast.create({
        title: 'Download not confirmed',
        description: canVerify(backup)
          ? result.error + ' Use Verify archive to check the backup.'
          : result.error,
        type: 'error',
      });
    }
  }

  const lockReason = backup.locked
    ? 'This backup is locked. Unlock it before it can be deleted or rotated out.'
    : null;
  const restoreReason =
    backup.status !== 'completed'
      ? `Only a finished backup can be restored. This one is ${copy.label.toLowerCase()}.`
      : unavailable;

  return (
    <li
      tabIndex={-1}
      className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3 py-4 wrap-anywhere focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span className="sr-only" id={descriptionId}>
        {backup.name}, {new Date(backup.createdAt).toLocaleString()}
      </span>
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className="min-w-0 text-subhead font-medium text-label wrap-anywhere"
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
          {backup.status === 'completed' && !invalidChecksum ? (
            <button
              type="button"
              className="hit-target min-w-0 font-sans text-caption font-medium text-label underline underline-offset-4"
              aria-describedby={descriptionId}
              aria-expanded={showDetails}
              aria-controls={showDetails ? detailsId : undefined}
              onClick={() => setShowDetails((open) => !open)}
            >
              Download details
            </button>
          ) : null}
        </p>

        {backup.lastRestoredAt ? (
          <p
            ref={restored ? null : note}
            aria-describedby={descriptionId}
            tabIndex={-1}
            onFocus={(event) => event.currentTarget.scrollIntoView?.({ block: 'center' })}
            className="rounded-sm text-caption text-label-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Last restored{' '}
            <time dateTime={backup.lastRestoredAt}>
              {new Date(backup.lastRestoredAt).toLocaleString(undefined, {
                dateStyle: 'medium',
                timeStyle: 'long',
              })}
            </time>
          </p>
        ) : null}
        {restored ? (
          <p
            ref={note}
            role="status"
            tabIndex={-1}
            onFocus={(event) => event.currentTarget.scrollIntoView?.({ block: 'center' })}
            className="rounded-sm text-subhead font-medium text-label focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Restored “{backup.name}”.{' '}
            {backupPin(backup)
              ? 'Check the pack version and files before starting the server.'
              : 'Check the files before starting the server.'}
          </p>
        ) : null}
        <BackupPack server={server} backup={backup} busy={restoring} />

        {canVerify(backup) ? (
          <>
            <p
              role="status"
              aria-atomic="true"
              className={cn(
                'text-caption text-label-secondary',
                !check && 'sr-only',
                typeof check === 'object' && 'error' in check && 'text-danger',
              )}
            >
              {check ? <span className="sr-only">{backup.name}. </span> : null}
              {checking ? (
                'Verifying archive…'
              ) : check === 'cancelled' ? (
                'Verification cancelled.'
              ) : check ? (
                'error' in check ? (
                  `Could not verify the archive. ${check.error}`
                ) : (
                  <>
                    Verified{' '}
                    <time dateTime={check.verifiedAt}>
                      {new Date(check.verifiedAt).toLocaleString(undefined, {
                        dateStyle: 'medium',
                        timeStyle: 'medium',
                      })}
                    </time>
                    {' · '}
                    {formatCount(check.entries, 'entry', 'entries')}
                    {' · '}
                    {formatBytes(check.bytes)} expanded
                  </>
                )
              ) : null}
            </p>
            {checking ? (
              <Button
                ref={cancelRef}
                aria-describedby={descriptionId}
                className={cn(ACTION, 'self-start')}
                variant="outline"
                onClick={() => verification.cancel(backup)}
              >
                Cancel verification
              </Button>
            ) : null}
          </>
        ) : backup.status === 'completed' ? (
          <p className="text-caption text-label-secondary">
            {invalidChecksum
              ? 'Verification unavailable. The recorded checksum is invalid, so downloads are blocked.'
              : 'Verification unavailable. This archive has no usable checksum.'}
          </p>
        ) : null}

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
              {showElapsed ? (
                <span aria-hidden className="tabular font-mono">
                  {formatDuration(elapsed)} elapsed.
                </span>
              ) : null}
            </p>
          </div>
        ) : null}

        {backup.error ? (
          <p className="max-w-prose text-caption text-danger">
            {backup.status === 'completed' ? 'Backup saved with a warning. ' : ''}
            {backup.error}
          </p>
        ) : null}
      </div>

      <div className="flex max-w-full flex-wrap items-center gap-2">
        {!canRestore ? null : restoreReason ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                aria-describedby={descriptionId}
                aria-label={`Restore — unavailable. ${restoreReason}`}
                aria-disabled="true"
                role="button"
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
          <Button
            className={ACTION}
            aria-describedby={descriptionId}
            onClick={(event) => onRestore(event.currentTarget)}
            variant="outline"
          >
            <Reload aria-hidden />
            Restore
          </Button>
        )}

        <Menu>
          <MenuTrigger asChild>
            <Button
              ref={trigger}
              aria-label={`More actions for ${backup.name}`}
              className="hit-target size-11 text-label-tertiary hover:text-label"
              size="icon-lg"
              variant="ghost"
            >
              <MoreVertical aria-hidden />
            </Button>
          </MenuTrigger>
          <MenuContent className="w-60 max-w-[calc(100vw-2rem)] [&_[role=menuitem]]:min-h-11 [&_[role=menuitem]]:whitespace-normal">
            <MenuItem
              disabled={backup.status !== 'completed' || invalidChecksum || download.busy}
              onClick={() => void beginDownload()}
              value="download"
            >
              <Download aria-hidden />
              {backup.status === 'completed'
                ? preparing
                  ? 'Preparing the download…'
                  : download.busy
                    ? 'Preparing another download…'
                    : 'Download the archive'
                : 'Download (not finished yet)'}
            </MenuItem>
            {canVerify(backup) ? (
              <MenuItem
                disabled={verification.busy}
                onClick={() => void verification.verify(backup)}
                value="verify"
              >
                <Shield aria-hidden />
                {checking
                  ? 'Verifying archive…'
                  : verification.busy
                    ? 'Verifying another archive…'
                    : 'Verify archive'}
              </MenuItem>
            ) : null}
            {canDelete ? (
              <>
                <MenuItem disabled={lockPending || restoring} onClick={onToggleLock} value="lock">
                  {backup.locked ? <Unlock aria-hidden /> : <Lock aria-hidden />}
                  {backup.locked ? 'Unlock' : 'Lock against rotation'}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  disabled={backup.locked || inFlight || restoring || lockPending}
                  onClick={onDelete}
                  value="delete"
                  variant="destructive"
                >
                  {backup.locked
                    ? 'Delete (unlock it first)'
                    : inFlight || restoring
                      ? 'Delete (backup is busy)'
                      : 'Delete backup'}
                </MenuItem>
              </>
            ) : null}
          </MenuContent>
        </Menu>
      </div>
      {backup.status === 'completed' && !invalidChecksum ? (
        <div hidden={!showDetails && !transfer} className="min-w-0 basis-full">
          <div className="flex max-w-prose flex-col gap-2 text-subhead text-label-secondary">
            {transfer ? (
              <p
                role="status"
                className={typeof transfer === 'object' ? 'text-danger' : 'text-label'}
              >
                <span className="sr-only">{backup.name}. </span>
                {transfer === 'preparing'
                  ? progress
                    ? 'Checking the archive before download…'
                    : 'Preparing the download…'
                  : transfer === 'cancelled'
                    ? 'Preparation cancelled. If the download already started, cancel it in your browser’s downloads.'
                    : transfer === 'handoff'
                      ? 'Open your browser’s downloads to track or cancel the transfer.'
                      : transfer.error}
              </p>
            ) : null}
            {preparing ? (
              <>
                {progress ? (
                  <p className="tabular">
                    {progress.total !== null
                      ? progress.bytes.toLocaleString() +
                        ' of ' +
                        formatCount(progress.total, 'byte')
                      : formatCount(progress.bytes, 'byte')}{' '}
                    checked
                  </p>
                ) : null}
                <Button
                  className={cn(ACTION, 'self-start')}
                  variant="outline"
                  ref={cancelRef}
                  aria-describedby={descriptionId}
                  onClick={() => download.cancel(backup)}
                >
                  Cancel preparation
                </Button>
              </>
            ) : null}
            {showDetails ? (
              <div id={detailsId} className="flex flex-col gap-2">
                <p className="font-medium text-label tabular">
                  {backup.sizeBytes === null
                    ? 'No recorded file size'
                    : 'Archive size · ' + formatCount(backup.sizeBytes, 'byte')}
                </p>
                {backup.checksum ? (
                  <>
                    <p>
                      An incomplete download may look finished. Before trusting your copy, compare
                      its SHA-256
                      {backup.sizeBytes === null ? '' : ' and size'} with this record. Verify
                      archive checks the server’s copy only.
                    </p>
                    <CopyBlock
                      label="SHA-256"
                      value={backup.checksum}
                      showLabel
                      className="@container"
                      maxHeightClass="max-h-none break-all select-all @max-[11rem]:ps-2 @max-[11rem]:pe-10"
                    />
                  </>
                ) : (
                  <p>
                    There is no checksum for this backup. Keep the original until you’ve checked
                    your saved copy.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------------------

function RestoreDialog({
  backup,
  serverName,
  finalFocusEl,
  isPending,
  onClose,
  onConfirm,
}: {
  backup: Backup | null;
  serverName: string;
  finalFocusEl: () => HTMLElement | null;
  isPending: boolean;
  onClose: () => void;
  onConfirm: (truncate: boolean) => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [truncate, setTruncate] = useState(false);
  const { server } = useServerScope();
  const pin =
    server.permissions.includes('backups.read') && server.id === backup?.serverId
      ? backupPin(backup)
      : null;
  const differentPin =
    pin &&
    server.variables.MODRINTH_MODPACK === pin.project &&
    server.variables.MODRINTH_VERSION &&
    server.variables.MODRINTH_VERSION !== pin.version;
  useEffect(() => setTruncate(false), [backup?.id]);

  return (
    <AlertDialog
      initialFocusEl={() => cancel.current}
      finalFocusEl={finalFocusEl}
      onOpenChange={({ open }) => (open ? undefined : onClose())}
      open={backup !== null}
    >
      <AlertDialogContent size="md">
        <AlertDialogBody
          tabIndex={0}
          role="region"
          aria-label="Restore details"
          className="flex flex-col gap-4 text-subhead text-label-secondary wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
        >
          <div className="flex flex-col gap-2">
            <AlertDialogTitle className="font-sans text-title-3 font-semibold text-label wrap-anywhere">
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
          </div>
          <ol className="flex list-decimal flex-col gap-2 ps-5">
            <li>If running, the server stops and disconnects players without warning.</li>
            <li>
              Platter checks the archive and needs space for a separate copy. Restoring replaces
              files with matching paths.
            </li>
            <li>
              The server stays stopped. Restoring leaves the configured pack version unchanged.
              Check it before starting.
            </li>
          </ol>

          {pin ? (
            <p>
              Configured at backup · Modrinth <span className="font-mono">{pin.project}</span> ·
              Version <strong className="font-mono font-medium text-label">{pin.version}</strong>.
              The installed version may differ.{' '}
              {differentPin ? (
                <strong className="font-medium text-label">
                  The configured version has since changed.
                </strong>
              ) : null}
            </p>
          ) : null}

          <label className="relative flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-separator-strong p-3">
            <input
              type="checkbox"
              className="peer sr-only"
              aria-describedby="restore-truncate-help"
              aria-labelledby="restore-truncate-label"
              checked={truncate}
              disabled={isPending}
              onChange={(event) => setTruncate(event.target.checked)}
            />
            <span
              aria-hidden
              data-checked={truncate ? '' : undefined}
              className={cn(
                checkboxVariants(),
                'mt-0.5 text-primary-foreground peer-checked:border-primary peer-checked:bg-primary peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/72 peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-background peer-disabled:opacity-60',
              )}
            >
              {truncate ? <Check className="size-3.5" /> : null}
            </span>
            <span className="flex min-w-0 flex-col gap-1">
              <span className="text-subhead font-medium text-label" id="restore-truncate-label">
                Replace all server files
              </span>
              <span
                className={cn(
                  'text-caption',
                  truncate ? 'font-medium text-danger' : 'text-label-secondary',
                )}
                id="restore-truncate-help"
                role={truncate ? 'alert' : undefined}
              >
                {truncate
                  ? 'Deletes files added since this backup.'
                  : pin
                    ? 'Merging keeps newer files, including mods, which may leave duplicates. For an exact restore, take a new backup first, then select this option.'
                    : 'By default, the restore keeps files added since this backup.'}
              </span>
            </span>
          </label>

          {isPending ? (
            <p role="status">Restoring files. Closing this window will not cancel the restore.</p>
          ) : null}
        </AlertDialogBody>

        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} className={ACTION}>
            {isPending ? 'Close' : 'Cancel'}
          </AlertDialogCancel>
          <AlertDialogAction
            className={ACTION}
            disabled={isPending}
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
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog
      initialFocusEl={() => cancel.current}
      onOpenChange={({ open }) => (open ? undefined : onClose())}
      open={backup !== null}
    >
      <AlertDialogContent size="sm">
        <AlertDialogBody
          tabIndex={0}
          role="region"
          aria-label="Delete details"
          className="flex flex-col gap-4 text-subhead text-label-secondary wrap-anywhere"
        >
          <div className="flex flex-col gap-2">
            <AlertDialogTitle className="font-sans text-title-3 font-semibold text-label wrap-anywhere">
              Delete “{backup?.name}”?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {backup ? (
                <>
                  Taken {formatRelativeTime(backup.createdAt)}
                  {backup.sizeBytes !== null ? `, ${formatBytes(backup.sizeBytes)}` : ''}. The
                  archive is removed from disk and cannot be restored afterwards.
                </>
              ) : null}
            </AlertDialogDescription>
          </div>
          {isPending ? (
            <p role="status">Deleting the archive. Closing this window will not cancel deletion.</p>
          ) : (
            <p>The server’s current files are untouched. This removes only the archive.</p>
          )}
        </AlertDialogBody>
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} className={ACTION}>
            {isPending ? 'Close' : 'Keep it'}
          </AlertDialogCancel>
          <AlertDialogAction
            className={ACTION}
            disabled={isPending}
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
