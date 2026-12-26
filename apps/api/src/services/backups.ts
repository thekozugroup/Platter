import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { Backup as BackupRow, Server } from '@prisma/client';
import {
  BACKUP_STATUSES,
  PlatterError,
  backupModpackSchema,
  backupStorageIdSchema,
  modpackVersionSchema,
  type Backup,
  type BackupStatus,
  type BackupStorage,
  type BackupVerification,
} from '@platter/shared';
import { config } from '../config.js';
import { prisma, writeTransaction } from '../db.js';
import { workerPool } from '../lib/worker-pool.js';
import { Deferred } from '../lib/async.js';
import { conflict, internal, invalidState, isPrismaKnownError, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { parseServerVariables } from '../lib/server-variables.js';
import {
  createServerArchive,
  finishServerArchive,
  removeBackupArchive,
  inspectBackupStorage,
  withArchiveSlot,
  restoreServerFiles,
  verifyServerArchive,
} from '../lib/storage.js';
import { readNativeFile, type BackupProgress } from '../lib/file-stream.js';
import type { ContainerState, OrchestrationDriver } from '../orchestration/driver.js';
import { getDriver } from '../orchestration/registry.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { recordAudit } from './audit.js';
import { serverBackupDir, serverDataDir } from '../lib/paths.js';
import { getBlueprint } from './blueprints.js';
import { withSnapshotGuard } from '../lib/restore-guard.js';
import { clearCrashRecord, sendCommand, stopServerHeldLock, withServerLock } from './lifecycle.js';

/**
 * Backups: a streamed `.tar.gz` of a server's data directory, hashed as it is written so
 * a restore can verify the archive before touching anything live.
 *
 * `createBackup` returns as soon as the row exists — the archive itself is built by
 * `runBackup` in the background, because a multi-gigabyte world can take minutes and an
 * HTTP request has no business blocking on it. The caller polls (or watches the audit
 * feed) for the status to move from `pending`/`running` to `completed`/`failed`.
 */

/** Keep separate histories of completed automatic snapshots and failed
 * attempts. A failed job must never displace a recovery point. */
const MAX_AUTOMATIC_BACKUPS_PER_SERVER = 10;

/**
 * A hard ceiling on backups of one server, automatic and manual together.
 *
 * Retention only ever rotated *automatic* backups, so `backups.create` — a permission in
 * the default-ish collaborator range — was an unbounded write primitive against the node's
 * disk: nothing rotated a manual backup away and nothing refused the next one. This is not
 * retention (it deletes nothing); it is the point at which Platter says no and asks the
 * operator to choose what to remove.
 */
const MAX_BACKUPS_PER_SERVER = 50;

// Claim the server synchronously, before looking up the node or creating a row.
let shuttingDown = false;
const backupsInFlight = new Map<string, Promise<void>>();
const restoresInFlight = new Set<Promise<RestoreResult>>();
const verifications = new Map<string, Promise<BackupVerification>>();
const inventories = new Map<string, { controller: AbortController; job: Promise<BackupStorage> }>();
const archiveChanges = new Map<string, number>();
let stopVerifications = new AbortController();
function checkShutdown() {
  if (shuttingDown) throw invalidState('Platter is shutting down. Try again after it restarts.');
}

function backupArchivePath(serverId: string, backupId: string): string {
  return path.join(config.backupDir, serverId, `${backupId}.tar.gz`);
}

export interface CreateBackupOptions {
  name?: string | null;
  ignore?: readonly string[];
  locked?: boolean;
  automatic?: boolean;
  actorId?: string | null;
}

function defaultBackupName(): string {
  return `Backup ${new Date().toISOString()}`;
}

type BackupTarget = Pick<Server, 'id' | 'nodeId' | 'status' | 'containerId' | 'suspended'>;
type CheckGame = () => Promise<void>;
const IDLE_STATUSES = ['offline', 'crashed', 'install_failed', 'suspended', 'provisioning'];
const LIVE_WARNING =
  'This backup was taken while the game was live. Recent saves may be missing. Stop the server and make a fresh backup before upgrading.';

/** Recheck the daemon even under the lifecycle lock. It can restart or replace
 * a game independently of Platter, including while the archive is streaming. */
function gameCheck(
  server: BackupTarget,
  driver: OrchestrationDriver,
  requestedAt: Date,
): CheckGame {
  let initial: ContainerState | undefined;
  return async () => {
    const state = await driver.inspect(server.id);
    // A queued job or startup recovery must not act on a replacement game.
    // Reconciliation can already have written the new container ID.
    const matches =
      server.status === 'running'
        ? !server.suspended &&
          state.exists &&
          state.running &&
          state.state === 'running' &&
          !!state.id &&
          state.id === server.containerId &&
          state.startedAt !== null &&
          Date.parse(state.startedAt) <= requestedAt.getTime()
        : IDLE_STATUSES.includes(server.status) &&
          !state.running &&
          ['absent', 'created', 'exited'].includes(state.state);
    if (
      !matches ||
      state.restarting ||
      (initial && (initial.id !== state.id || initial.startedAt !== state.startedAt))
    ) {
      throw invalidState(
        'The game state changed or could not be confirmed. Stop the server and retry the backup.',
      );
    }
    initial ??= state;
  };
}

export function backupInProgress(serverId: string) {
  return backupsInFlight.has(serverId);
}

export async function createBackup(
  serverId: string,
  options: CreateBackupOptions = {},
): Promise<BackupRow> {
  return (await beginBackup(serverId, options)).row;
}

export const BACKUP_RUN_PREFIX = 'running-backup:';
interface ScheduleClaim {
  id: string;
  marker: string;
}

/** The scheduler needs the result of its own worker, not a queue receipt
 * or a later lookup that can race rotation or another job on this server. */
export async function createScheduledBackup(
  serverId: string,
  actorId: string | null,
  onlyWhenOnline: boolean,
  claim?: ScheduleClaim,
) {
  const { row, completion } = await beginBackup(
    serverId,
    { automatic: true, actorId },
    onlyWhenOnline,
    claim,
  );
  return { backupId: row.id, error: await completion };
}

async function beginBackup(
  serverId: string,
  options: CreateBackupOptions,
  onlyWhenOnline = false,
  claim?: ScheduleClaim,
) {
  checkShutdown();
  cancelInventory(serverId);
  if (backupsInFlight.has(serverId)) {
    throw conflict('A backup is already running for this server.');
  }
  const finished = new Deferred<void>();
  backupsInFlight.set(serverId, finished.promise);
  function release() {
    backupsInFlight.delete(serverId);
    finished.resolve(undefined);
  }

  try {
    const server = await prisma.server.findUnique({
      where: { id: serverId },
      select: {
        id: true,
        name: true,
        nodeId: true,
        status: true,
        containerId: true,
        suspended: true,
      },
    });
    if (!server) throw notFound('server');
    if (onlyWhenOnline && (server.status !== 'running' || server.suspended))
      throw invalidState('The server was offline.');
    if (server.status !== 'running' && !IDLE_STATUSES.includes(server.status)) {
      throw invalidState('Wait for the server operation to finish before taking a backup.');
    }
    const driver = await getDriver(server.nodeId);
    await driver.assertDataMount(serverId);

    try {
      if (!(await lstat(serverDataDir(serverId))).isDirectory())
        throw notFound('server data directory');
    } catch {
      throw notFound('server data directory');
    }

    checkShutdown();
    const { row, replaced } = await writeTransaction(async (tx) => {
      // A mount check can race a delete. Serialize this claim with the
      // lifecycle transition that refuses pending and active backups.
      const ready = await tx.server.findUnique({
        where: { id: serverId, status: server.status, nodeId: server.nodeId },
        select: { id: true },
      });
      if (!ready) throw invalidState('The server changed. Refresh it before taking a backup.');
      const existing = await tx.backup.count({ where: { serverId } });
      // An older installation may already have filled every slot with
      // failures. Replace one failed automatic record only, atomically.
      // Such a row conveys no ownership of any file on disk.
      const replaced =
        options.automatic && existing === MAX_BACKUPS_PER_SERVER
          ? await tx.backup.findFirst({
              where: { serverId, automatic: true, locked: false, status: 'failed' },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: { id: true, name: true },
            })
          : null;
      if (replaced)
        await tx.backup.delete({
          where: { id: replaced.id, serverId, locked: false, automatic: true, status: 'failed' },
        });
      else if (existing >= MAX_BACKUPS_PER_SERVER) {
        throw conflict(
          `${server.name} already has ${MAX_BACKUPS_PER_SERVER} backups, which is the most Platter keeps. Delete one before making another.`,
        );
      }
      checkShutdown();
      const row = await tx.backup.create({
        data: {
          id: newId('bak'),
          serverId,
          name: options.name?.trim() || defaultBackupName(),
          status: 'pending',
          automatic: options.automatic ?? false,
          locked: options.locked ?? false,
          createdById: options.actorId ?? null,
        },
      });
      // A restart can recover this exact job, even if it completed before
      // the scheduler wrote its result. Never attach a job to an edited action.
      if (claim) {
        const linked = await tx.schedule.updateMany({
          where: { id: claim.id, serverId, action: 'backup', lastRunStatus: claim.marker },
          data: { lastRunStatus: BACKUP_RUN_PREFIX + row.id },
        });
        if (linked.count !== 1) throw conflict('The schedule changed before the backup started.');
      }
      return { row, replaced };
    });

    if (replaced) await auditRotation(serverId, replaced);
    await recordAudit({
      action: 'backup.created',
      targetType: 'backup',
      actorId: options.actorId ?? null,
      targetId: row.id,
      targetName: row.name,
      metadata: { serverId, automatic: row.automatic },
    });

    // Track the preflight and the background worker as one shutdown unit.
    const completion = runBackup(row, options.ignore ?? [], server)
      .catch((error: unknown) => {
        process.stderr.write(`could not finish backup ${row.id}: ${String(error)}\n`);
        return backupFailure(error);
      })
      .finally(release);
    return { row, completion };
  } catch (error) {
    release();
    throw error;
  }
}

// Never include arbitrary template commands or daemon output in a backup warning.
function savingHint(blueprintKey: string) {
  const caution = 'Recent changes may be unsaved. Check the game console and ';
  if (blueprintKey === 'minecraft-java') return caution + 'run save-on if needed before playing.';
  if (blueprintKey === 'minecraft-bedrock')
    return caution + 'run save resume if needed before playing.';
  return caution + 'ensure saving is enabled before playing.';
}

/** Re-enable saving before marking a backup complete, including after a failed flush. */
async function resumeSaving(
  server: Pick<Server, 'id' | 'blueprintKey'>,
  commands: readonly string[],
  check: CheckGame,
): Promise<string | null> {
  let failed = false;
  for (const command of commands) {
    try {
      await check();
      await sendCommand(server.id, command);
    } catch {
      failed = true;
    }
  }
  if (!failed) return null;
  const warning = 'Could not resume saving after backup. ' + savingHint(server.blueprintKey);
  getLogHub(server.id).system(warning);
  return warning;
}

function saveCommands(server: { status: string; blueprintKey: string; suspended: boolean }) {
  if (server.suspended || server.status !== 'running') return null;
  const blueprint = getBlueprint(server.blueprintKey);
  return blueprint.features.console ? blueprint.saveCommands : null;
}

/** Called after reconciliation and before the scheduler can start new jobs. */
export async function recoverInterruptedBackups(
  logger: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  shuttingDown = false;
  if (stopVerifications.signal.aborted) stopVerifications = new AbortController();
  const interrupted = await prisma.backup.findMany({
    where: { status: { in: ['pending', 'running'] } },
    select: {
      id: true,
      serverId: true,
      status: true,
      createdAt: true,
      server: {
        select: {
          id: true,
          nodeId: true,
          containerId: true,
          status: true,
          blueprintKey: true,
          suspended: true,
        },
      },
    },
  });
  for (const row of interrupted) {
    let warning: string | null = null;
    if (row.status === 'running') {
      try {
        const check = gameCheck(row.server, await getDriver(row.server.nodeId), row.createdAt);
        const commands = saveCommands(row.server);
        if (commands) {
          // A successful stdin write cannot prove the game resumed saving.
          warning =
            (await resumeSaving(row.server, commands.resume, check)) ??
            'Asked the game to resume saving. ' + savingHint(row.server.blueprintKey);
        } else await check();
      } catch {
        warning = savingHint(row.server.blueprintKey);
      }
    }
    const message = ['Backup interrupted by a restart.', warning].filter(Boolean).join(' ');
    await prisma.backup.updateMany({
      where: { id: row.id, status: row.status },
      data: { status: 'failed', error: message, completedAt: new Date() },
    });
    logger.warn({ backupId: row.id, serverId: row.serverId }, message);
  }
}

export async function drainBackupJobs(): Promise<void> {
  shuttingDown = true;
  // A read-only check can yield its slot immediately. A restore that has
  // started publishing must always run to completion.
  stopVerifications.abort(invalidState('Verification stopped because Platter is shutting down.'));
  await Promise.allSettled([
    ...backupsInFlight.values(),
    ...restoresInFlight,
    ...verifications.values(),
    ...[...inventories.values()].map((scan) => scan.job),
  ]);
}

function unconfirmedArchive(
  row: BackupRow,
  checksum: string,
  cause: unknown,
  warning?: string | null,
) {
  // Never remove a published archive on an ambiguous database or fsync failure.
  // An administrator can identify and verify the exact file from the operator log.
  const message =
    'The archive was written but Platter could not confirm it was saved and recorded. Ask an administrator to preserve and verify the archive before cleanup.';
  process.stderr.write(
    `Backup ${row.id} on server ${row.serverId}: ${message} Expected SHA-256 ${checksum}. ${String(cause)}\n`,
  );
  return internal([message, warning].filter(Boolean).join(' '), cause);
}

async function publishArchive(
  row: BackupRow,
  maxBytes: number,
  ignore: readonly string[],
  check: CheckGame,
) {
  const directory = serverBackupDir(row.serverId);
  const result = await createServerArchive({
    root: serverDataDir(row.serverId),
    archive: backupArchivePath(row.serverId, row.id) + '.part',
    ignore,
    maxBytes,
  });

  // The game process must still match the one whose saving we paused.
  // Never unlink a stage by path after releasing the creating worker.
  try {
    await check();
  } catch (error) {
    await finishServerArchive(directory, row.id, result.receipt, false);
    throw error;
  }
  const { warning } = await finishServerArchive(directory, row.id, result.receipt, true);
  if (warning) throw unconfirmedArchive(row, result.checksum, new Error(warning));
  return result;
}

/** Copy only the two public IDs from a canonical pin. Legacy servers may
 * contain URLs with credentials, slugs or release labels. Never persist
 * their raw variables or contact an external registry during a backup. */
function configuredModpack(server: Pick<Server, 'blueprintKey' | 'variables' | 'id'>) {
  if (server.blueprintKey !== 'minecraft-java') return null;
  const vars = parseServerVariables(server.variables, server.id);
  if (
    vars['TYPE'] !== 'MODRINTH' ||
    !modpackVersionSchema.shape.loaders.element.safeParse(vars['MODRINTH_LOADER']).success ||
    !/^\d+\.\d+(?:\.\d+)?(?:-(?:pre|rc)\d+)?$/.test(vars['VERSION'] ?? '')
  )
    return null;
  return publicPin(vars['MODRINTH_MODPACK'], vars['MODRINTH_VERSION']);
}

function publicPin(project: string | null | undefined, version: string | null | undefined) {
  if (!project || !version || version.toUpperCase() === 'SNAPSHOT') return null;
  const pin = backupModpackSchema.safeParse({ project, version });
  return pin.success ? pin.data : null;
}

async function takeSnapshot(
  row: BackupRow,
  ignore: readonly string[],
  requested: BackupTarget,
): Promise<void> {
  const server = await prisma.server.findUnique({ where: { id: row.serverId } });
  if (!server) throw notFound('server');
  if (
    server.status !== requested.status ||
    server.nodeId !== requested.nodeId ||
    server.containerId !== requested.containerId ||
    server.suspended !== requested.suspended
  ) {
    throw invalidState(
      'The server changed while the backup was queued. Check its status and try again.',
    );
  }
  const driver = await getDriver(server.nodeId);
  // The node or game binding could have changed while this job was pending.
  await driver.assertDataMount(row.serverId);
  const check = gameCheck(server, driver, row.createdAt);
  await check();
  checkShutdown();
  const commands = saveCommands(server);
  // The server was reread under the same lock as version staging. The pin
  // when queued may differ, and the configured build may not have run yet.
  const pin = configuredModpack(server);
  await prisma.backup.update({
    where: { id: row.id },
    data: {
      status: 'running',
      modrinthProjectId: pin?.project ?? null,
      modrinthVersionId: pin?.version ?? null,
    },
  });
  let result;
  let failure: unknown;
  let warning: string | null = null;
  let pauseAttempted = false;
  checkShutdown();
  try {
    if (server.status === 'running') {
      getLogHub(row.serverId).system(LIVE_WARNING);
    }
    if (commands) {
      try {
        for (const command of commands.flush) {
          await check();
          pauseAttempted = true;
          await sendCommand(row.serverId, command);
        }
      } catch {
        throw invalidState('Could not pause game saving. Stop the server and retry the backup.');
      }
    }
    result = await publishArchive(row, server.diskMb * 1024 * 1024, ignore, check);
  } catch (error) {
    failure = error;
  } finally {
    if (commands && pauseAttempted) warning = await resumeSaving(server, commands.resume, check);
  }
  if (!result) {
    if (!warning) throw failure;
    throw new PlatterError('invalid_state', backupFailure(failure) + ' ' + warning, {
      cause: failure,
    });
  }
  if (server.status === 'running') warning = warning ? `${warning} ${LIVE_WARNING}` : LIVE_WARNING;
  try {
    await prisma.backup.update({
      where: { id: row.id },
      data: {
        status: 'completed',
        sizeBytes: BigInt(result.bytes),
        checksum: result.checksum,
        completedAt: new Date(),
        error: warning,
      },
    });
  } catch (error) {
    throw unconfirmedArchive(row, result.checksum, error, warning);
  }
}

// Keep filesystem diagnostics (including private host paths) out of the API.
function backupFailure(error: unknown) {
  return error instanceof PlatterError
    ? error.message
    : 'Could not write the backup. Check disk space, permissions and the Platter logs.';
}

async function runBackup(
  row: BackupRow,
  ignore: readonly string[],
  requested: BackupTarget,
): Promise<string | null> {
  let failure: string | null = null;
  try {
    await withArchiveSlot(() =>
      withServerLock(row.serverId, () =>
        withSnapshotGuard(row.serverId, () => takeSnapshot(row, ignore, requested)),
      ),
    );
  } catch (error) {
    const message = backupFailure(error);
    if (!(error instanceof PlatterError))
      process.stderr.write(`Backup ${row.id} failed: ${String(error)}\n`);
    getLogHub(row.serverId).system(message);
    await prisma.backup
      .updateMany({
        where: { id: row.id, status: { in: ['pending', 'running'] } },
        data: { status: 'failed', error: message, completedAt: new Date() },
      })
      .catch((updateError: unknown) => {
        process.stderr.write(`failed to record a failed backup: ${String(updateError)}\n`);
      });
    failure = message;
  }
  if (row.automatic)
    await enforceRetention(row.serverId, failure === null).catch((error: unknown) => {
      process.stderr.write(`failed to rotate an old backup: ${String(error)}\n`);
    });
  return failure;
}

async function enforceRetention(serverId: string, completed: boolean): Promise<void> {
  for (const status of completed ? ['completed', 'failed'] : ['failed']) {
    const excess = await prisma.backup.findMany({
      where: { serverId, automatic: true, locked: false, status },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: MAX_AUTOMATIC_BACKUPS_PER_SERVER,
      select: { id: true, name: true },
    });
    for (const old of excess.reverse()) {
      if (await removeArchive(serverId, old.id, status)) await auditRotation(serverId, old);
    }
  }
}

async function auditRotation(serverId: string, old: Pick<BackupRow, 'id' | 'name'>) {
  await recordAudit({
    action: 'backup.deleted',
    targetType: 'backup',
    actorId: null,
    targetId: old.id,
    targetName: old.name,
    metadata: { serverId, reason: 'retention' },
  });
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function listBackups(serverId: string): Promise<BackupRow[]> {
  return prisma.backup.findMany({ where: { serverId }, orderBy: { createdAt: 'desc' } });
}

export async function getBackup(id: string): Promise<BackupRow> {
  const row = await prisma.backup.findUnique({ where: { id } });
  if (!row) throw notFound('backup');
  return row;
}

export async function getBackupDownload(
  serverId: string,
  id: string,
  signal?: AbortSignal,
  onCheck?: BackupProgress,
) {
  const row = await getBackup(id);
  if (row.serverId !== serverId) throw notFound('backup');
  if (row.status !== 'completed') throw notFound('backup archive');

  // Publish the length and bytes of one open descriptor. Rotation or a
  // rename between the HTTP headers and body cannot select a new archive.
  // Only legacy records with no stored digest use the ordinary download.
  // A malformed record must never silently disable the integrity check.
  if (row.checksum !== null && !/^[a-f0-9]{64}$/i.test(row.checksum))
    throw conflict('The recorded backup checksum is invalid. Check the backup record.');
  const sizeBytes = row.sizeBytes === null ? null : Number(row.sizeBytes);
  if (sizeBytes !== null && (sizeBytes < 0 || !Number.isSafeInteger(sizeBytes)))
    throw conflict('The recorded backup size is invalid. Check the backup record.');
  const download = await readNativeFile(
    serverBackupDir(serverId),
    `${row.id}.tar.gz`,
    null,
    signal,
    row.checksum === null
      ? 'download'
      : { checksum: row.checksum, sizeBytes, ...(onCheck && { onCheck }) },
  );
  if (row.sizeBytes !== null && BigInt(download.sizeBytes) !== row.sizeBytes) {
    download.stream.destroy();
    throw conflict('That backup archive does not match its recorded size.');
  }
  return {
    ...download,
    filename: `${row.name.replace(/[^\w.-]+/g, '_')}.tar.gz`,
  };
}

function toBackupStatus(value: string): BackupStatus {
  // A row this build does not recognise is reported as failed rather than mislabelled as
  // whichever status happens to be first in the union.
  return (BACKUP_STATUSES as readonly string[]).includes(value)
    ? (value as BackupStatus)
    : 'failed';
}

/** BigInt -> number at the wire boundary. Safe for anything short of an exabyte world. */
export function toBackupWire(row: BackupRow): Backup {
  return {
    id: row.id,
    serverId: row.serverId,
    name: row.name,
    status: toBackupStatus(row.status),
    sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
    checksum: row.checksum,
    configuredModpack: publicPin(row.modrinthProjectId, row.modrinthVersionId),
    automatic: row.automatic,
    locked: row.locked,
    error: row.error,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    lastRestoredAt: row.lastRestoredAt?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------------------
// Backup storage inventory

// Independent, bounded read capacity. A scan never occupies a writer slot.
const inspectSlot = workerPool(
  2,
  0,
  'Other backup storage checks are in progress. Try again shortly.',
);
const RECORD_LIMIT = 256;

// Readers cannot defer a scheduled backup or a manual change. A write can
// start and finish during a single worker call, so invalidate the exact
// in-flight scan even when the final records would look unchanged.
function cancelInventory(serverId: string) {
  inventories
    .get(serverId)
    ?.controller.abort(
      conflict(
        'Backup storage changed during the check. Check again when the current operation finishes.',
      ),
    );
}

async function withArchiveChange<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  cancelInventory(serverId);
  archiveChanges.set(serverId, (archiveChanges.get(serverId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const count = (archiveChanges.get(serverId) ?? 1) - 1;
    if (count) archiveChanges.set(serverId, count);
    else archiveChanges.delete(serverId);
  }
}

async function inventoryRows(serverId: string) {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: {
      status: true,
      backups: {
        orderBy: { id: 'asc' },
        take: RECORD_LIMIT + 1,
        select: { id: true, status: true, sizeBytes: true },
      },
    },
  });
  // Server removal sets deleting before touching the archive directory
  // and leaves it set on failure. Success removes the server entirely.
  if (
    !server ||
    server.status === 'deleting' ||
    server.backups.some((row) => ['pending', 'running', 'restoring'].includes(row.status))
  ) {
    throw conflict('The backup store is busy. Wait for the current operation to finish.');
  }
  return server.backups;
}

async function inspectStorage(serverId: string, signal: AbortSignal): Promise<BackupStorage> {
  signal.throwIfAborted();
  const rows = await inventoryRows(serverId);
  signal.throwIfAborted();
  // A truncated list would make legitimate archives appear untracked.
  if (
    rows.length > RECORD_LIMIT ||
    rows.some(
      (row) =>
        !backupStorageIdSchema.safeParse(row.id).success ||
        (row.status !== 'completed' && row.status !== 'failed') ||
        (row.sizeBytes !== null &&
          (row.sizeBytes < 0n || row.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER))),
    )
  ) {
    return {
      checkedAt: new Date().toISOString(),
      complete: false,
      recognizedFiles: 0,
      checkedBackups: 0,
      issues: [],
    };
  }
  const records = rows.map((row) => ({
    id: row.id,
    completed: row.status === 'completed',
    sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
  }));
  const report = await inspectBackupStorage(config.backupDir, serverId, records, signal);
  signal.throwIfAborted();
  const current = await inventoryRows(serverId);
  signal.throwIfAborted();
  if (
    rows.length !== current.length ||
    rows.some(
      (row, i) =>
        row.id !== current[i]?.id ||
        row.status !== current[i]?.status ||
        row.sizeBytes !== current[i]?.sizeBytes,
    )
  ) {
    throw conflict('Backup records changed during the storage check. Check again.');
  }
  return { ...report, checkedAt: new Date().toISOString() };
}

export async function checkBackupStorage(
  serverId: string,
  client?: AbortSignal,
): Promise<BackupStorage> {
  checkShutdown();
  if (inventories.has(serverId) || backupsInFlight.has(serverId) || archiveChanges.has(serverId)) {
    throw conflict('A backup operation is in progress. Check storage again when it finishes.');
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    stopVerifications.signal,
    ...(client ? [client] : []),
  ]);
  const job = inspectSlot(() => inspectStorage(serverId, signal), signal);
  inventories.set(serverId, { controller, job });
  try {
    const report = await job;
    signal.throwIfAborted();
    return report;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    inventories.delete(serverId);
  }
}

// ---------------------------------------------------------------------------
// Lock / delete
// ---------------------------------------------------------------------------

export async function setBackupLocked(id: string, locked: boolean): Promise<BackupRow> {
  // The archive may rotate after the route verified ownership. Let the
  // write itself decide which operation won without a second preflight.
  try {
    return await prisma.backup.update({ where: { id }, data: { locked } });
  } catch (error) {
    if (isPrismaKnownError(error) && error.code === 'P2025') throw notFound('backup');
    throw error;
  }
}

// Claim a deletable row before unlinking anything. A concurrent restore or
// lock wins if it changed the row after the caller read it. A failed unlink
// rolls the deletion back, keeping the archive visible for another attempt.
async function removeArchive(serverId: string, id: string, status: string): Promise<boolean> {
  if (status !== 'completed' && status !== 'failed') return false;
  return writeTransaction(async (tx) => {
    const removed = await tx.backup.deleteMany({
      where: { id, serverId, locked: false, status },
    });
    if (removed.count !== 1) return false;
    // A failed no-clobber publication can mean the destination belonged to
    // someone else. Only remove archives this row successfully published.
    if (status === 'completed') await removeBackupArchive(serverBackupDir(serverId), id);
    return true;
  });
}

export async function deleteBackup(id: string, actorId: string | null = null): Promise<void> {
  const row = await prisma.backup.findUnique({ where: { id } });
  if (!row) throw notFound('backup');
  if (row.locked) throw conflict('This backup is locked. Unlock it before deleting.');
  if (row.status === 'pending' || row.status === 'running' || row.status === 'restoring') {
    throw invalidState('This backup is busy and cannot be deleted right now.');
  }

  if (
    !(await withArchiveChange(row.serverId, () => removeArchive(row.serverId, row.id, row.status)))
  ) {
    throw conflict('That backup is now locked or busy. Refresh the list before deleting.');
  }
  await recordAudit({
    action: 'backup.deleted',
    targetType: 'backup',
    actorId,
    targetId: id,
    targetName: row.name,
    metadata: { serverId: row.serverId },
  });
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

export interface RestoreOptions {
  /** Replace the whole tree at commit. By default keep unrelated existing files. */
  truncate?: boolean;
  actorId?: string | null;
}

export interface RestoreResult {
  /** True if the server was running and this call stopped it to perform the restore. */
  stoppedServer: boolean;
  warning?: string;
}

function verifyContents(row: BackupRow, diskMb: number, signal?: AbortSignal) {
  if (!row.checksum) throw invalidState('This backup has no checksum to verify.');
  return verifyServerArchive(
    {
      root: serverDataDir(row.serverId),
      archive: backupArchivePath(row.serverId, row.id),
      checksum: row.checksum,
      sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
      maxBytes: diskMb * 1024 * 1024,
    },
    signal,
  );
}

/** A read-only check. Do not claim the restore lock, stop the game or alter backup history. */
export async function verifyBackup(
  serverId: string,
  id: string,
  client?: AbortSignal,
): Promise<BackupVerification> {
  checkShutdown();
  const signal = client
    ? AbortSignal.any([client, stopVerifications.signal])
    : stopVerifications.signal;
  if (verifications.has(serverId))
    throw conflict('Another backup is being verified on this server.');
  const job = withArchiveSlot(async () => {
    checkShutdown();
    const row = await prisma.backup.findFirst({
      where: { serverId, id },
      include: { server: { select: { diskMb: true } } },
    });
    if (!row) throw notFound('backup');
    if (row.status !== 'completed') throw invalidState('Only completed backups can be verified.');
    const { bytes, entries } = await verifyContents(row, row.server.diskMb, signal);
    signal.throwIfAborted();
    // Rotation and disk-limit edits do not wait for a read-only scan.
    const current = await prisma.backup.findFirst({
      where: {
        id,
        serverId,
        status: 'completed',
        checksum: row.checksum,
        sizeBytes: row.sizeBytes,
        server: { diskMb: row.server.diskMb },
      },
      select: { id: true },
    });
    signal.throwIfAborted();
    if (!current) throw conflict('The backup or disk limit changed. Verify the archive again.');
    return { bytes, entries, verifiedAt: new Date().toISOString() };
  }, signal);
  verifications.set(serverId, job);
  try {
    return await job;
  } catch (error) {
    // A queued slot and a running worker can surface different abort errors.
    signal.throwIfAborted();
    throw error;
  } finally {
    verifications.delete(serverId);
  }
}

const RESTORE_STOPS: readonly string[] = ['starting', 'running', 'restarting'];
const RESTORE_READY: readonly string[] = ['offline', 'crashed', 'install_failed'];

async function performRestore(row: BackupRow, options: RestoreOptions): Promise<RestoreResult> {
  checkShutdown(); // The archive slot may have been queued.
  if (row.checksum === null) {
    throw internal('That backup has no recorded checksum and cannot be safely restored.');
  }

  const archive = backupArchivePath(row.serverId, row.id);
  const checksum = row.checksum;
  // The server must remain stopped through the atomic exchange. A restore
  // always finishes under the lock, even after an HTTP disconnect.
  return withServerLock(row.serverId, () =>
    withSnapshotGuard(row.serverId, async () => {
      checkShutdown(); // The lifecycle lock may also have been queued.
      const server = await prisma.server.findUnique({ where: { id: row.serverId } });
      if (!server) throw notFound('server');

      if (server.suspended) {
        throw invalidState(
          `${server.name} is suspended, so this backup cannot be restored right now.`,
        );
      }

      const driver = await getDriver(server.nodeId);
      // Check the exact daemon and bind before requesting any downtime.
      await driver.assertDataMount(row.serverId);
      let stoppedServer = false;
      if (RESTORE_STOPS.includes(server.status)) {
        // Parse and hash before downtime. The restore still verifies the
        // bytes it consumes because the archive can change after this check.
        await verifyContents(row, server.diskMb);
        checkShutdown();
        getLogHub(row.serverId).system(`Stopping ${server.name} to restore backup "${row.name}"…`);
        // The held-lock form: `stopServer` would queue behind the lock we are holding.
        await stopServerHeldLock(row.serverId, options.actorId ?? null);
        stoppedServer = true;
      } else if (!RESTORE_READY.includes(server.status)) {
        throw invalidState(`${server.name} is busy, so this backup cannot be restored right now.`);
      }

      const state = await driver.inspect(row.serverId);
      if (
        state.running ||
        state.restarting ||
        !['absent', 'created', 'exited'].includes(state.state)
      ) {
        throw invalidState('Restore requires a stopped container. Check the server on its node.');
      }

      const root = serverDataDir(row.serverId);
      // The worker publishes a missing directory only after full verification.
      // Leaving an empty placeholder on failure would let a new world boot.
      // After dispatch the worker owns the exchange. Wait for its result even
      // if shutdown starts between staging the last file and publishing it.
      checkShutdown();
      // A crash can interrupt us after publication and before bookkeeping.
      // Forget the old checkpoint first. A failed copy can lose a hint, but
      // restored files must never inherit a previous boot's readiness.
      if (server.modpackBoot) {
        await prisma.server.update({ where: { id: row.serverId }, data: { modpackBoot: null } });
        checkShutdown();
      }
      const restored = await restoreServerFiles({
        root,
        archive,
        checksum,
        truncate: options.truncate ?? false,
        maxBytes: server.diskMb * 1024 * 1024,
      });
      if (server.status === 'crashed') clearCrashRecord(row.serverId);
      // The worker has confirmed publication. Record it while this server is
      // still locked, before another restore can commit or the archive can rotate.
      let warning = restored.warning;
      try {
        const saved = await prisma.backup.updateMany({
          where: { id: row.id, serverId: row.serverId, status: 'restoring' },
          data: { lastRestoredAt: new Date() },
        });
        if (saved.count !== 1) throw new Error('Restore claim missing');
      } catch {
        // The files are already live. Never suggest repeating the exchange to
        // repair missing bookkeeping or expose database diagnostics to readers.
        const note = 'Files were restored, but the last restore time could not be recorded.';
        process.stderr.write(`Backup ${row.id}: ${note}\n`);
        warning = [warning, note].filter(Boolean).join(' ');
      }
      if (warning) getLogHub(row.serverId).system(warning);
      getLogHub(row.serverId).system(
        `Restored from backup "${row.name}"${options.truncate ? ' (replaced the data directory)' : ''}.`,
      );

      return { stoppedServer, ...(warning ? { warning } : {}) };
    }),
  );
}

export async function restoreBackup(
  backupId: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  checkShutdown();
  const job = restoreWithGuard(backupId, options);
  restoresInFlight.add(job);
  try {
    return await job;
  } finally {
    restoresInFlight.delete(job);
  }
}

async function restoreWithGuard(backupId: string, options: RestoreOptions): Promise<RestoreResult> {
  const row = await prisma.backup.findUnique({
    where: { id: backupId },
    select: { serverId: true },
  });
  if (!row) throw notFound('backup');
  checkShutdown();
  return withArchiveChange(row.serverId, () => claimAndRestore(row.serverId, backupId, options));
}

async function claimAndRestore(
  serverId: string,
  backupId: string,
  options: RestoreOptions,
): Promise<RestoreResult> {
  // Claims the row atomically: only a `completed` backup can move to `restoring`, so two
  // concurrent restores of the same backup — or a restore racing its own deletion — see
  // exactly one winner. A server already marked for deletion rejects the claim.
  const claimed = await prisma.backup.updateMany({
    where: { id: backupId, serverId, status: 'completed', server: { status: { not: 'deleting' } } },
    data: { status: 'restoring' },
  });
  if (claimed.count === 0) {
    const existing = await prisma.backup.findUnique({ where: { id: backupId } });
    if (!existing) throw notFound('backup');
    throw invalidState('That backup is not ready to be restored.');
  }

  let result: RestoreResult | undefined;
  try {
    checkShutdown();
    const row = await prisma.backup.findUniqueOrThrow({ where: { id: backupId } });
    checkShutdown();
    result = await withArchiveSlot(() => performRestore(row, options));
    await recordAudit({
      action: 'backup.restored',
      targetType: 'backup',
      actorId: options.actorId ?? null,
      targetId: row.id,
      targetName: row.name,
      metadata: {
        serverId: row.serverId,
        truncate: options.truncate ?? false,
        stoppedServer: result.stoppedServer,
      },
    });
  } finally {
    // `restoring` is a transient busy-state on the row, not a statement about the
    // archive: whether the restore succeeded or failed, the backup itself is still the
    // same valid archive it was before, so it always goes back to `completed`.
    try {
      await prisma.backup.update({
        where: { id: backupId, status: 'restoring' },
        data: { status: 'completed' },
      });
    } catch (error) {
      const warning =
        'The backup may still appear busy. Restart Platter to release interrupted restore claims. Check the server files before retrying.';
      process.stderr.write(
        `Could not release restore claim for ${backupId}. ${warning} ${String(error)}\n`,
      );
      // Preserve an earlier failure, or surface both warnings after a successful
      // exchange. A bookkeeping failure must never invite another restore.
      if (result) result.warning = [result.warning, warning].filter(Boolean).join(' ');
    }
  }
  return result;
}
