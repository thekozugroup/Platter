import { PlatterError, backupStorageSchema, serverPathSchema } from '@platter/shared';
import { writtenSchema } from './file-stream.js';
import { z } from 'zod';
import { workerPool } from './worker-pool.js';
import { runNative } from './native.js';

const statsSchema = z.object({
  warning: z.string().min(1).max(512).optional(),
  bytes: z.number().int().nonnegative().safe(),
  entries: z.number().int().nonnegative().safe(),
});

interface ArchivePaths {
  root: string;
  archive: string;
  maxBytes: number;
}

export interface RestoreInput extends ArchivePaths {
  checksum: string;
  truncate: boolean;
}

const archiveStatsSchema = statsSchema.extend({ checksum: z.string().regex(/^[a-f0-9]{64}$/) });

export async function createServerArchive(input: ArchivePaths & { ignore: readonly string[] }) {
  return runNative(
    'platter-storage',
    [JSON.stringify({ op: 'backup', ...input })],
    archiveStatsSchema.extend({ receipt: z.string().min(1).max(192) }),
    { timeoutMs: 0 },
  );
}

// Only the staged file identified by the creating worker may be promoted
// or discarded. The caller holds the archive slot through this second step.
export function finishServerArchive(root: string, id: string, receipt: string, publish: boolean) {
  return runNative(
    'platter-storage',
    [JSON.stringify({ op: 'finishbackup', root, id, receipt, publish })],
    statsSchema,
    { timeoutMs: 0 },
  );
}

// Interactive listings have their own budget, independent of archive and
// background metrics jobs. A closed tab immediately gives up its queue position.
const withDirectorySlot = workerPool(
  2,
  32,
  'Too many folders are being listed. Try again shortly.',
);
// A boot-local identity, never persisted across restores or sent to the client.
export function launchRoot(root: string, initialize = false) {
  return withDirectorySlot(async () => {
    const result = await runNative(
      'platter-storage',
      [JSON.stringify({ op: 'launchRoot', root, initialize })],
      z.strictObject({
        identity: z
          .string()
          .max(72)
          .regex(/^-?\d+:\d+:\d+$/),
      }),
      { timeoutMs: 10_000 },
    );
    return result.identity;
  });
}

/** Only send save selection settings. Never send the server environment or RCON password. */
export function planFactorioSave(
  root: string,
  saveName: string,
  loadLatest: boolean,
  generateNew: boolean,
) {
  return withDirectorySlot(() =>
    runNative(
      'platter-storage',
      [JSON.stringify({ op: 'factorioSave', root, saveName, loadLatest, generateNew })],
      z.object({ generate: z.boolean() }),
      { timeoutMs: 10_000 },
    ),
  );
}

const directoryPageSchema = z.object({
  total: z.number().int().nonnegative().max(1_000_000),
  unavailable: z.number().int().nonnegative().max(1_000_000),
  entries: z
    .array(
      z.object({
        name: z
          .string()
          .min(1)
          .max(1024)
          .regex(/^[^/\\]+$/)
          .refine((name) => !name.includes('\0') && name !== '.' && name !== '..'),
        type: z.enum(['file', 'directory', 'symlink']),
        sizeBytes: z.number().int().nonnegative().safe(),
        mode: z.string().regex(/^[0-7]{4}$/),
        modifiedMs: z.number().int().min(-8.64e15).max(8.64e15),
        editable: z.boolean(),
      }),
    )
    .max(4096),
});

export function listDirectory(
  input: {
    root: string;
    directory: string;
    search: string;
    sort: 'name' | 'size' | 'modified';
    direction: 'asc' | 'desc';
    offset: number;
    limit: number;
    maxEditBytes: number;
    binaryExtensions: string[];
  },
  signal?: AbortSignal,
) {
  return withDirectorySlot(
    () =>
      runNative(
        'platter-storage',
        [JSON.stringify({ op: 'list', ...input })],
        directoryPageSchema,
        { timeoutMs: 20_000, signal, maxBuffer: input.limit > 200 ? 8 * 1024 * 1024 : undefined },
      ),
    signal,
  );
}

export const withArchiveSlot = workerPool(
  2,
  32,
  'Too many archive, backup and restore jobs are pending. Try again later.',
);

export function inspectBackupStorage(
  root: string,
  serverId: string,
  records: { id: string; completed: boolean; sizeBytes: number | null }[],
  signal: AbortSignal,
) {
  return runNative(
    'platter-storage',
    [JSON.stringify({ op: 'inventory', root, serverId, records })],
    backupStorageSchema.omit({ checkedAt: true }),
    { timeoutMs: 10_000, signal, maxBuffer: 64 * 1024 },
  );
}

// Deletion already holds the lifecycle lock. It must never queue behind
// an archive job waiting for that lock. Keep the worker through process exit.
const teardown = workerPool(2, 16, 'Too many servers are being removed. Retry deletion shortly.');
export function removeServerStorage(serversRoot: string, backupsRoot: string, serverId: string) {
  return teardown(() =>
    runNative(
      'platter-storage',
      [JSON.stringify({ op: 'removeserver', serversRoot, backupsRoot, serverId })],
      statsSchema,
      { timeoutMs: 0 },
    ),
  );
}

const editSlot = workerPool(4, 24, 'Too many file edits are queued. Try again shortly.');
const editedSchema = writtenSchema.extend({
  type: z.enum(['file', 'directory', 'symlink']),
  modifiedMs: z.number().int().min(-8.64e15).max(8.64e15),
});
const deletedSchema = z.object({
  deleted: z.array(serverPathSchema).max(500),
  warning: z.string().min(1).max(512).optional(),
});

export type FileChange =
  | { op: 'mkdir'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'copy'; from: string; to: string; maxBytes: number };

export function changeEntry(input: FileChange & { root: string }) {
  const run = () =>
    runNative('platter-storage', [JSON.stringify(input)], editedSchema, { timeoutMs: 0 });
  // The caller already claimed an archive slot for the recursive operations.
  return input.op === 'copy' ? run() : editSlot(run);
}

export function removeEntries(root: string, paths: readonly string[]) {
  return runNative(
    'platter-storage',
    [JSON.stringify({ op: 'delete', root, paths })],
    deletedSchema,
    { timeoutMs: 0, maxBuffer: 3 * 1024 * 1024 },
  );
}

export type FileArchive = { destination: string } & (
  { op: 'compress'; paths: readonly string[] } | { op: 'extract'; archive: string }
);

// Publication can span several exclusive renames. Keep the server locked
// until the worker exits, even if the browser closes during extraction.
export async function runFileArchive(input: FileArchive & { root: string; maxBytes: number }) {
  try {
    return await runNative(
      'platter-storage',
      [JSON.stringify(input)],
      input.op === 'compress' ? archiveStatsSchema : statsSchema,
      { timeoutMs: 0 },
    );
  } catch (error) {
    if (
      input.op === 'extract' &&
      error instanceof PlatterError &&
      error.code === 'insufficient_resources'
    ) {
      throw new PlatterError(
        'payload_too_large',
        'The archive exceeds the extraction limits or the available disk space. Check the server disk allowance and free space.',
        { cause: error },
      );
    }
    throw error;
  }
}

/** Called after the database claims a deletable row. Never wait on an
 * archive slot while holding the transaction that rotation needs. */
export function removeBackupArchive(root: string, id: string) {
  return runNative(
    'platter-storage',
    [JSON.stringify({ op: 'removebackup', root, id })],
    statsSchema,
    { timeoutMs: 0 },
  );
}

/** Read only. Callers hold an archive slot through verification or restore preflight. */
export function verifyServerArchive(
  input: ArchivePaths & { checksum: string; sizeBytes: number | null },
  signal?: AbortSignal,
) {
  return runNative(
    'platter-storage',
    [JSON.stringify({ op: 'verifybackup', ...input })],
    statsSchema,
    { timeoutMs: 0, ...(signal && { signal }) },
  );
}

/** No client abort or hard timeout across the atomic swap. Always wait for exit. */
export async function restoreServerFiles(input: RestoreInput) {
  try {
    return await runNative(
      'platter-storage',
      [JSON.stringify({ op: 'restore', ...input })],
      statsSchema,
      { timeoutMs: 0 },
    );
  } finally {
    invalidateDiskUsage(input.root);
  }
}

export function checkStorageRecovery(root: string) {
  return runNative('platter-storage', [JSON.stringify({ op: 'recovery', root })], statsSchema, {
    timeoutMs: 10_000,
  });
}

async function walk(root: string): Promise<number> {
  const result = await runNative(
    'platter-storage',
    [JSON.stringify({ op: 'usage', root })],
    statsSchema,
    { timeoutMs: 60_000 },
  );
  return result.bytes;
}

const MAX_CACHED = 256;
const TTL_MS = 10_000;
const sizes = new Map<string, { bytes: number; at: number }>();
const inFlight = new Map<string, Promise<number>>();
const scan = workerPool(2, MAX_CACHED, 'Too many disk measurements are pending.');

export function invalidateDiskUsage(root: string): void {
  sizes.delete(root);
  inFlight.delete(root);
}

/**
 * Console polling, metrics and node summaries often ask about the same world
 * concurrently. Share one walk and cap competing I/O across different roots.
 * A stale walk invalidated by a restore cannot repopulate the cache.
 */
export async function measureDiskUsage(root: string): Promise<number> {
  const cached = sizes.get(root);
  if (cached && performance.now() - cached.at < TTL_MS) return cached.bytes;
  const pending = inFlight.get(root);
  if (pending) return pending;
  const job = scan(() => walk(root));
  inFlight.set(root, job);
  try {
    const bytes = await job;
    if (inFlight.get(root) === job) {
      sizes.delete(root);
      const first = sizes.keys().next();
      if (sizes.size >= MAX_CACHED && !first.done) sizes.delete(first.value);
      sizes.set(root, { bytes, at: performance.now() });
    }
    return bytes;
  } finally {
    if (inFlight.get(root) === job) inFlight.delete(root);
  }
}
