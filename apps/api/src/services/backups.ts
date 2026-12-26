import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { create as tarCreate } from 'tar';
import type { Backup as BackupRow } from '@prisma/client';
import { BACKUP_STATUSES, type Backup, type BackupStatus } from '@platter/shared';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { conflict, internal, invalidState, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { restoreServerFiles } from '../lib/storage.js';
import { getDriver } from '../orchestration/registry.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { recordAudit } from './audit.js';
import { serverDataDir } from '../lib/paths.js';
import { getBlueprint } from './blueprints.js';
import { withRestoreGuard } from '../lib/restore-guard.js';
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

/** Automatic backups beyond this many (per server, oldest first) are rotated away. Manual
 * backups are exempt — an operator who asked for one by hand did not ask for it to expire. */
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

/** Servers currently being backed up, in this process. The authoritative guard against
 * two backups of the same server running at once — the DB row exists before this is set,
 * but nothing else reads or writes the archive until this is held. */
const backupsInFlight = new Set<string>();

function backupArchivePath(serverId: string, backupId: string): string {
  return path.join(config.backupDir, serverId, `${backupId}.tar.gz`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

// ---------------------------------------------------------------------------
// A deliberately minimal glob, for the `ignore` list
// ---------------------------------------------------------------------------

/**
 * Deliberately not a regular expression.
 *
 * The obvious compiler — `**` to `.*`, `*` to `[^/]*` — is a denial-of-service primitive.
 * `ignore` is attacker-controlled (50 patterns of 200 characters each), and `**a**a**a…`
 * compiles to `^.*a.*a.*a…$`, whose backtracking grows about 7x per repetition: 23
 * characters already costs seconds against a 60-character filename, and the match runs
 * synchronously inside tar's `filter`, so the event loop — HTTP, every console socket, the
 * scheduler, the crash supervisor — stops with it.
 *
 * These four token kinds are simulated directly instead, one subject character at a time
 * over the set of reachable token positions. That is O(pattern x subject) with no
 * backtracking at all, so the worst case is bounded by the input sizes rather than
 * exponential in them.
 */
type GlobToken =
  /** A literal character. */
  | { kind: 'char'; value: string }
  /** `?` — exactly one character, but never a separator. */
  | { kind: 'one' }
  /** `*` — any run of characters within a single path segment. */
  | { kind: 'star' }
  /** `**` — any run of characters, separators included. */
  | { kind: 'globstar' };

function tokenizeGlob(pattern: string): GlobToken[] {
  const chars = Array.from(pattern);
  const tokens: GlobToken[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? '';
    if (ch === '*' && chars[i + 1] === '*') {
      i += 1;
      // A run of wildcards collapses into one: `.*[^/]*` and `[^/]*.*` both accept exactly
      // what `.*` accepts, so keeping them apart only costs states to walk.
      const last = tokens[tokens.length - 1];
      if (last?.kind === 'globstar') continue;
      if (last?.kind === 'star') tokens[tokens.length - 1] = { kind: 'globstar' };
      else tokens.push({ kind: 'globstar' });
    } else if (ch === '*') {
      const last = tokens[tokens.length - 1];
      if (last?.kind === 'star' || last?.kind === 'globstar') continue;
      tokens.push({ kind: 'star' });
    } else if (ch === '?') {
      tokens.push({ kind: 'one' });
    } else {
      tokens.push({ kind: 'char', value: ch });
    }
  }
  return tokens;
}

/**
 * Bit i means the first i tokens matched. A literal or '?' advances one
 * position, a star can stay put, and either star can also match nothing.
 * Adjacent stars have already been collapsed, so a single shift covers all
 * zero-width transitions. A legal pattern has at most 201 bits of state.
 */
function compileGlob(pattern: string): (subject: string) => boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) return (subject) => subject === pattern;
  const tokens = tokenizeGlob(pattern);
  const literals = new Map<string, bigint>();
  let one = 0n;
  let star = 0n;
  let globstar = 0n;
  let end = 1n;
  for (const token of tokens) {
    switch (token.kind) {
      case 'char':
        literals.set(token.value, (literals.get(token.value) ?? 0n) | end);
        break;
      case 'one':
        one |= end;
        break;
      case 'star':
        star |= end;
        break;
      case 'globstar':
        globstar |= end;
        break;
    }
    end <<= 1n;
  }

  const wildcards = star | globstar;
  const close = (states: bigint) => states | ((states & wildcards) << 1n);
  const suffix = pattern.slice(Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?')) + 1);
  return (subject) => {
    if (suffix && !subject.endsWith(suffix)) return false;
    let states = close(1n);
    for (const ch of subject) {
      const advance = (literals.get(ch) ?? 0n) | (ch === '/' ? 0n : one);
      const stay = ch === '/' ? globstar : wildcards;
      states = close(((states & advance) << 1n) | (states & stay));
      if (states === 0n) return false;
    }
    return (states & end) !== 0n;
  };
}

/**
 * `*`, `**` and `?` only, matched against the basename unless the pattern itself contains
 * a `/`. Enough for what operators actually type (`*.log`, `cache/**`) without pulling in
 * a globbing dependency for four characters.
 */
export function compileIgnoreMatcher(patterns: readonly string[]): (entryPath: string) => boolean {
  const compiled = [...new Set(patterns)]
    .filter((pattern) => pattern.trim().length > 0)
    .map((pattern) => ({ matches: compileGlob(pattern), basenameOnly: !pattern.includes('/') }));
  if (compiled.length === 0) return () => false;

  return (entryPath: string): boolean => {
    const normalised = entryPath.replace(/^\.\/+/, '');
    const basename = normalised.slice(normalised.lastIndexOf('/') + 1);
    return compiled.some(({ matches, basenameOnly }) =>
      matches(basenameOnly ? basename : normalised),
    );
  };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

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

export async function createBackup(
  serverId: string,
  options: CreateBackupOptions = {},
): Promise<BackupRow> {
  // Checked and set with no `await` between them, which is what makes this atomic: two
  // concurrent calls both awaiting the lookups below would otherwise both see the guard
  // clear and both start a backup. Nothing here is a lock in any other sense — it lives in
  // this process only — but that is also all "one backup per server at a time" needs to be.
  if (backupsInFlight.has(serverId)) {
    throw conflict('A backup is already running for this server.');
  }
  backupsInFlight.add(serverId);

  try {
    const server = await prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw notFound('server');
    const driver = await getDriver(server.nodeId);
    await driver.assertDataMount(serverId);

    try {
      if (!(await lstat(serverDataDir(serverId))).isDirectory())
        throw notFound('server data directory');
    } catch {
      throw notFound('server data directory');
    }

    // A `pending`/`running` row with nobody in this process actually writing to it means a
    // previous process died mid-backup. Failing it here — rather than refusing every future
    // backup for this server forever — is what makes that self-healing.
    const stuck = await prisma.backup.findFirst({
      where: { serverId, status: { in: ['pending', 'running'] } },
    });
    if (stuck) {
      await prisma.backup.update({
        where: { id: stuck.id },
        data: { status: 'failed', error: 'Interrupted by a restart.', completedAt: new Date() },
      });
    }

    // After the stuck-row sweep above, so a failed run left by a restart is not counted
    // against the ceiling forever.
    const existing = await prisma.backup.count({ where: { serverId } });
    if (existing >= MAX_BACKUPS_PER_SERVER) {
      throw conflict(
        `${server.name} already has ${MAX_BACKUPS_PER_SERVER} backups, which is the most Platter keeps. Delete one before making another.`,
      );
    }

    const row = await prisma.backup.create({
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

    await recordAudit({
      action: 'backup.created',
      targetType: 'backup',
      actorId: options.actorId ?? null,
      targetId: row.id,
      targetName: row.name,
      metadata: { serverId, automatic: row.automatic },
    });

    // Not awaited: the caller gets the `pending` row back now, and the archive is built
    // in the background. `backupsInFlight` is only cleared once that finishes.
    void runBackup(row, options.ignore ?? []).finally(() => backupsInFlight.delete(serverId));
    return row;
  } catch (error) {
    backupsInFlight.delete(serverId);
    throw error;
  }
}

/**
 * Holds a running game still while its files are read.
 *
 * `tar` streaming a Minecraft region directory mid-write produces an archive that passes
 * its own checksum — the hash is of what was read — and still restores a corrupt world. The
 * games that can be told to stop writing have a console command for exactly this, so it is
 * asked for; a game that has no console, or a server that is not running, needs nothing.
 *
 * Returns the resume step, which the caller must run whatever happens: a world left with
 * saving switched off would lose everything since the backup on its next crash.
 */
async function quiesce(serverId: string): Promise<() => Promise<void>> {
  const noop = async (): Promise<void> => undefined;
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { status: true, suspended: true, blueprintKey: true },
  });
  if (!server || server.suspended || server.status !== 'running') return noop;

  let blueprint;
  try {
    blueprint = await getBlueprint(server.blueprintKey);
  } catch {
    return noop;
  }
  if (!blueprint.features.console || blueprint.saveCommands === null) return noop;

  const { flush, resume } = blueprint.saveCommands;
  try {
    for (const command of flush) await sendCommand(serverId, command);
  } catch (error) {
    // A game that refused the command is backed up live rather than not at all; the
    // console line above is the operator's record that it was not quiesced.
    getLogHub(serverId).system(`Could not pause saving before the backup: ${messageOf(error)}`);
    return async () => {
      for (const command of resume) await sendCommand(serverId, command).catch(() => undefined);
    };
  }

  return async () => {
    for (const command of resume) {
      await sendCommand(serverId, command).catch((error: unknown) => {
        getLogHub(serverId).system(`Could not resume saving after the backup: ${messageOf(error)}`);
      });
    }
  };
}

async function runBackup(row: BackupRow, ignore: readonly string[]): Promise<void> {
  const dataDir = serverDataDir(row.serverId);
  const archivePath = backupArchivePath(row.serverId, row.id);
  const temp = `${archivePath}.part`;
  try {
    // Publish and mark completed under the same lock as server deletion.
    await withServerLock(row.serverId, async () => {
      await prisma.backup.update({ where: { id: row.id }, data: { status: 'running' } });
      await mkdir(path.dirname(archivePath), { recursive: true });
      const resume = await quiesce(row.serverId);
      try {
        const { sizeBytes, checksum } = await writeArchive(dataDir, temp, ignore);
        await rename(temp, archivePath);
        await prisma.backup.update({
          where: { id: row.id },
          data: {
            status: 'completed',
            sizeBytes: BigInt(sizeBytes),
            checksum,
            completedAt: new Date(),
          },
        });
      } finally {
        await resume();
      }
    });
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    await prisma.backup
      .updateMany({
        where: { id: row.id, status: { in: ['pending', 'running'] } },
        data: { status: 'failed', error: messageOf(error), completedAt: new Date() },
      })
      .catch((updateError: unknown) => {
        process.stderr.write(`failed to record a failed backup: ${String(updateError)}\n`);
      });
    return;
  }
  // A retention error must never demote the completed, restorable archive.
  if (row.automatic)
    await enforceRetention(row.serverId).catch((error: unknown) => {
      process.stderr.write(`failed to rotate an old backup: ${String(error)}\n`);
    });
}

/** Never buffers the archive: the tar stream is hashed and written a chunk at a time, so a
 * multi-gigabyte world costs a bounded amount of memory, not one buffer the size of it. */
async function writeArchive(
  sourceDir: string,
  destPath: string,
  ignore: readonly string[],
): Promise<{ sizeBytes: number; checksum: string }> {
  const isIgnored = compileIgnoreMatcher(ignore);
  // An unsupported entry makes the archive unusable. Record it in the async
  // filter and fail the job after draining the stream, before publishing.
  let unsupported = false;
  const pack = tarCreate(
    {
      gzip: true,
      cwd: sourceDir,
      portable: true,
      strict: true,
      filter: (entryPath, entry) => {
        if (isIgnored(entryPath)) return false;
        if (
          'isDirectory' in entry &&
          (entry.isDirectory() || (entry.isFile() && entry.nlink === 1))
        )
          return true;
        unsupported = true;
        return false;
      },
    },
    ['.'],
  );

  const hash = createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  await pipeline(pack, counter, createWriteStream(destPath, { flags: 'wx', mode: 0o600 }));
  if (unsupported)
    throw new Error(
      'The server contains a link or special file. Exclude that path before trying again.',
    );
  return { sizeBytes: bytes, checksum: hash.digest('hex') };
}

async function enforceRetention(serverId: string): Promise<void> {
  const eligible = await prisma.backup.findMany({
    where: { serverId, automatic: true, locked: false, status: { in: ['completed', 'failed'] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true },
  });
  const excess = eligible.length - MAX_AUTOMATIC_BACKUPS_PER_SERVER;
  if (excess <= 0) return;

  for (const old of eligible.slice(0, excess)) {
    if (!(await removeArchive(serverId, old.id))) continue;
    // Routine housekeeping, not a human decision — recorded as system-initiated, same as
    // a schedule firing.
    await recordAudit({
      action: 'backup.deleted',
      targetType: 'backup',
      actorId: null,
      targetId: old.id,
      targetName: old.name,
      metadata: { serverId, reason: 'retention' },
    });
  }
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

export interface BackupDownload {
  absolutePath: string;
  filename: string;
  sizeBytes: number;
}

export async function getBackupDownload(serverId: string, id: string): Promise<BackupDownload> {
  const row = await getBackup(id);
  if (row.serverId !== serverId) throw notFound('backup');
  if (row.status !== 'completed') throw notFound('backup archive');

  const archivePath = backupArchivePath(row.serverId, row.id);
  const info = await lstat(archivePath).catch(() => null);
  if (!info?.isFile()) throw notFound('backup archive');

  return {
    absolutePath: archivePath,
    filename: `${row.name.replace(/[^\w.-]+/g, '_')}.tar.gz`,
    sizeBytes: info.size,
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
    automatic: row.automatic,
    locked: row.locked,
    error: row.error,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------------------
// Lock / delete
// ---------------------------------------------------------------------------

export async function setBackupLocked(id: string, locked: boolean): Promise<BackupRow> {
  const row = await prisma.backup.findUnique({ where: { id } });
  if (!row) throw notFound('backup');
  return prisma.backup.update({ where: { id }, data: { locked } });
}

// Claim a deletable row before unlinking anything. A concurrent restore or
// lock wins if it changed the row after the caller read it. A failed unlink
// rolls the deletion back, keeping the archive visible for another attempt.
async function removeArchive(serverId: string, id: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const removed = await tx.backup.deleteMany({
      where: { id, serverId, locked: false, status: { in: ['completed', 'failed'] } },
    });
    if (removed.count !== 1) return false;
    await rm(backupArchivePath(serverId, id), { force: true });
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

  if (!(await removeArchive(row.serverId, row.id))) {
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
}

// Verify a running server's archive *before* requesting downtime. The Rust
// worker checks the exact bytes it extracts in every case, including offline.
async function verifyBeforeStop(filePath: string, expected: string): Promise<void> {
  const file = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await file.stat()).isFile()) throw conflict('That backup archive is not a regular file.');
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false }))
      hash.update(chunk as Buffer);
    if (hash.digest('hex') !== expected)
      throw conflict('That backup archive failed its checksum check and will not be restored.');
  } finally {
    await file.close();
  }
}

const RESTORE_STOPS: readonly string[] = ['starting', 'running', 'restarting'];
const RESTORE_READY: readonly string[] = ['offline', 'crashed', 'install_failed'];

async function performRestore(row: BackupRow, options: RestoreOptions): Promise<RestoreResult> {
  if (row.checksum === null) {
    throw internal('That backup has no recorded checksum and cannot be safely restored.');
  }

  const archive = backupArchivePath(row.serverId, row.id);
  const checksum = row.checksum;
  // The server must remain stopped through the atomic exchange. A restore
  // always finishes under the lock, even after an HTTP disconnect.
  return withServerLock(row.serverId, () =>
    withRestoreGuard(row.serverId, async () => {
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
        await verifyBeforeStop(archive, checksum);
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
      await mkdir(root, { recursive: true });
      const restored = await restoreServerFiles({
        root,
        archive,
        checksum,
        truncate: options.truncate ?? false,
        maxBytes: server.diskMb * 1024 * 1024,
      });
      if (server.status === 'crashed') clearCrashRecord(row.serverId);
      if (restored.warning) getLogHub(row.serverId).system(restored.warning);
      getLogHub(row.serverId).system(
        `Restored from backup "${row.name}"${options.truncate ? ' (replaced the data directory)' : ''}.`,
      );

      return { stoppedServer };
    }),
  );
}

export async function restoreBackup(
  backupId: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  // Claims the row atomically: only a `completed` backup can move to `restoring`, so two
  // concurrent restores of the same backup — or a restore racing its own deletion — see
  // exactly one winner.
  const claimed = await prisma.backup.updateMany({
    where: { id: backupId, status: 'completed' },
    data: { status: 'restoring' },
  });
  if (claimed.count === 0) {
    const existing = await prisma.backup.findUnique({ where: { id: backupId } });
    if (!existing) throw notFound('backup');
    throw invalidState('That backup is not ready to be restored.');
  }

  const row = await prisma.backup.findUniqueOrThrow({ where: { id: backupId } });
  try {
    const result = await performRestore(row, options);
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
    return result;
  } finally {
    // `restoring` is a transient busy-state on the row, not a statement about the
    // archive: whether the restore succeeded or failed, the backup itself is still the
    // same valid archive it was before, so it always goes back to `completed`.
    await prisma.backup
      .update({ where: { id: backupId }, data: { status: 'completed' } })
      .catch(() => undefined);
  }
}
