import { PlatterError } from '@platter/shared';

// The lifecycle lock serializes archive operations with power and deletion. File
// uploads also exclude backups, restores, mod changes and archives. Check and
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

/** Claim exclusively before touching the tree. Acquire both locks before the first await. */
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
      'Wait for the archive, backup, restore or mod change to finish before editing server files.',
      {
        retryable: true,
      },
    );
  }
  editors.set(serverId, (editors.get(serverId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    // Independent uploads can finish in any order.
    const count = editors.get(serverId) ?? 0;
    if (count > 1) editors.set(serverId, count - 1);
    else editors.delete(serverId);
  }
}
