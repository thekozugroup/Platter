import { useLayoutEffect, useRef, useState } from 'react';
import { backupVerificationSchema, type Backup, type BackupVerification } from '@platter/shared';
import { api, errorMessage } from '@/lib/api-client';

type Result = 'pending' | 'cancelled' | BackupVerification | { error: string };

function key(backup: Backup) {
  return `${backup.serverId}/${backup.id}/${backup.checksum}/${backup.sizeBytes}`;
}

export function canVerify(backup: Backup) {
  return backup.status === 'completed' && /^[a-f\d]{64}$/i.test(backup.checksum ?? '');
}

/** Only the currently readable archives can keep a result or an active request. */
export function useBackupVerification(rows: readonly Backup[]) {
  const active = useRef<{ id: string; controller: AbortController } | null>(null);
  const [checks, setChecks] = useState<ReadonlyMap<string, Result>>(new Map());

  useLayoutEffect(() => () => active.current?.controller.abort(), []);
  useLayoutEffect(() => {
    const available = new Set(rows.filter(canVerify).map(key));
    if (active.current && !available.has(active.current.id)) {
      active.current.controller.abort();
      active.current = null;
    }
    setChecks((previous) => {
      const kept = [...previous].filter(([id]) => available.has(id));
      return kept.length === previous.size ? previous : new Map(kept);
    });
  }, [rows]);

  function record(id: string, result: Result) {
    setChecks((previous) => new Map(previous).set(id, result));
  }

  function cancel(backup: Backup) {
    if (active.current?.id !== key(backup)) return;
    active.current.controller.abort();
    active.current = null;
    record(key(backup), 'cancelled');
  }

  async function verify(backup: Backup) {
    if (active.current || !canVerify(backup)) return;
    const id = key(backup);
    const controller = new AbortController();
    active.current = { id, controller };
    record(id, 'pending');
    try {
      const result = await api.post<BackupVerification>(
        `/servers/${backup.serverId}/backups/${backup.id}/verify`,
        {},
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        const report = backupVerificationSchema.safeParse(result);
        record(
          id,
          report.success ? report.data : { error: 'The server returned an incomplete report.' },
        );
      }
    } catch (error) {
      if (!controller.signal.aborted) record(id, { error: errorMessage(error) });
    } finally {
      if (active.current?.controller === controller) active.current = null;
    }
  }

  return {
    verify,
    cancel,
    busy: [...checks.values()].includes('pending'),
    result: (backup: Backup) => (canVerify(backup) ? checks.get(key(backup)) : undefined),
  };
}
