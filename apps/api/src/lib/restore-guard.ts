import { PlatterError } from '@platter/shared';

// The lifecycle lock serializes archive operations with power and deletion. File
// uploads and mod downloads also exclude backups, restores and archives. Check and
// claim synchronously before the first await, just like the lifecycle lock.
const snapshots = new Set<string>();
const editors = new Map<string, number>();

/** Reject busy requests before they queue. Recheck when claiming the files. */
export function assertFilesIdle(serverId: string): void {
  if (snapshots.has(serverId) || editors.has(serverId)) {
    throw new PlatterError(
      'invalid_state',
      'Server files are changing. Try again when the current operation finishes.',
      {
        retryable: true,
      },
    );
  }
}

/** Called inside the lifecycle lock, before stopping the game or touching the live tree. */
export async function withSnapshotGuard<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  assertFilesIdle(serverId);
  snapshots.add(serverId);
  try {
    return await work();
  } finally {
    snapshots.delete(serverId);
  }
}

export const withRestoreGuard = withSnapshotGuard;

/** Cover the entire edit, including resolving paths and any read/modify/write steps. */
export async function withDataEdit<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  if (snapshots.has(serverId)) {
    throw new PlatterError(
      'invalid_state',
      'Wait for the archive, backup or restore to finish before changing server files.',
      {
        retryable: true,
      },
    );
  }
  editors.set(serverId, (editors.get(serverId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    // Edits can finish in any order, including nested edits in a mod approval.
    const count = editors.get(serverId) ?? 0;
    if (count > 1) editors.set(serverId, count - 1);
    else editors.delete(serverId);
  }
}
