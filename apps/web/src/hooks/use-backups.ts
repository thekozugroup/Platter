import { useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import { type z } from 'zod';
import {
  type restoreBackupRequestSchema,
  type Backup,
  type CreateBackupRequest,
} from '@platter/shared';
import { api, errorMessage } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';
import { startDownload } from '@/lib/download.js';

/** `restoreBackupRequestSchema` has no exported named type; inferred rather than hand-typed. */
type RestoreBackupRequest = z.infer<typeof restoreBackupRequestSchema>;

export function isBackupActive(backup: Backup): boolean {
  return ['pending', 'running', 'restoring'].includes(backup.status);
}

export function useBackups(
  serverId: string,
  options: { enabled?: boolean; pollActive?: boolean } = {},
): UseQueryResult<{ data: Backup[] }> {
  return useQuery<{ data: Backup[] }>({
    queryKey: queryKeys.backups.all(serverId),
    enabled: options.enabled ?? true,
    ...(options.pollActive && {
      staleTime: 0,
      refetchInterval: (query) => (query.state.data?.data.some(isBackupActive) ? 3000 : false),
    }),
    queryFn: () => api.get<{ data: Backup[] }>(`/servers/${serverId}/backups`),
  });
}

/** Not optimistic — the archive builds in the background and starts life as `pending`;
 *  there is nothing to predict, only the real row the API just created. */
export function useCreateBackup(
  serverId: string,
): UseMutationResult<Backup, Error, CreateBackupRequest> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateBackupRequest) =>
      api.post<Backup>(`/servers/${serverId}/backups`, body),
    onSuccess: (backup) => {
      queryClient.setQueryData<{ data: Backup[] }>(queryKeys.backups.all(serverId), (previous) => ({
        data: previous ? [backup, ...previous.data] : [backup],
      }));
    },
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups.all(serverId) }),
  });
}

interface LockContext {
  previous: { data: Backup[] } | undefined;
}

export interface LockBackupInput {
  backupId: string;
  locked: boolean;
}

/** Optimistic — matches the guide's own example: locking is a pure metadata flag with an
 *  instant, obvious rollback. */
export function useLockBackup(
  serverId: string,
): UseMutationResult<Backup, Error, LockBackupInput, LockContext> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ backupId, locked }: LockBackupInput) =>
      api.patch<Backup>(`/servers/${serverId}/backups/${backupId}`, { locked }),
    onMutate: async ({ backupId, locked }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.backups.all(serverId) });
      const previous = queryClient.getQueryData<{ data: Backup[] }>(
        queryKeys.backups.all(serverId),
      );
      queryClient.setQueryData<{ data: Backup[] }>(queryKeys.backups.all(serverId), (current) =>
        current
          ? {
              data: current.data.map((backup) =>
                backup.id === backupId ? { ...backup, locked } : backup,
              ),
            }
          : current,
      );
      return { previous };
    },
    onError: (_error, _input, context) => {
      if (context?.previous)
        queryClient.setQueryData(queryKeys.backups.all(serverId), context.previous);
    },
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups.all(serverId) }),
  });
}

/** Not optimistic — a locked or in-flight backup can refuse deletion server-side. */
export function useDeleteBackup(serverId: string): UseMutationResult<{ ok: true }, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (backupId: string) =>
      api.delete<{ ok: true }>(`/servers/${serverId}/backups/${backupId}`),
    onSuccess: (_result, backupId) => {
      queryClient.setQueryData<{ data: Backup[] }>(queryKeys.backups.all(serverId), (current) =>
        current ? { data: current.data.filter((backup) => backup.id !== backupId) } : current,
      );
    },
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups.all(serverId) }),
  });
}

export interface RestoreBackupResult {
  ok: true;
  stoppedServer: boolean;
  warning?: string;
}

/** Never optimistic: restoring stops the server, overwrites its data volume and can take a
 *  while — exactly the class of action the guide says never to fake. */
export function useRestoreBackup(
  serverId: string,
): UseMutationResult<
  RestoreBackupResult,
  Error,
  { backupId: string; truncate?: RestoreBackupRequest['truncate'] }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ backupId, truncate = false }) =>
      api.post<RestoreBackupResult>(`/servers/${serverId}/backups/${backupId}/restore`, {
        truncate,
      }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.detail(serverId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups.all(serverId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.all(serverId) });
    },
  });
}

type DownloadResult = 'preparing' | 'handoff' | 'cancelled' | { error: string };

function downloadKey(archive: Backup) {
  return JSON.stringify([archive.serverId, archive.id, archive.checksum, archive.sizeBytes]);
}

/** Own the check until the browser takes over. Never hold file data or credentials here. */
export function useDownloadBackup(rows: readonly Backup[]) {
  const active = useRef<AbortController | null>(null);
  const [transfer, setTransfer] = useState<{ key: string; result: DownloadResult }>();

  useLayoutEffect(() => {
    function abort() {
      active.current?.abort();
      active.current = null;
    }
    const unsubscribe = api.onTokenChange((token) => {
      if (!token) {
        abort();
        setTransfer(undefined);
      }
    });
    return () => {
      unsubscribe();
      abort();
    };
  }, []);

  useLayoutEffect(() => {
    if (
      transfer &&
      !rows.some((row) => row.status === 'completed' && downloadKey(row) === transfer.key)
    ) {
      active.current?.abort();
      active.current = null;
      setTransfer(undefined);
    }
  }, [rows, transfer]);

  async function start(archive: Backup, onCheck: (bytes: number, total: number | null) => void) {
    if (active.current || archive.status !== 'completed' || !rows.includes(archive)) return;
    const key = downloadKey(archive);
    const controller = new AbortController();
    active.current = controller;
    setTransfer({ key, result: 'preparing' });
    let result: DownloadResult;
    try {
      await startDownload(
        `/servers/${archive.serverId}/backups/${archive.id}/download-grant`,
        {},
        {
          signal: controller.signal,
          onCheck(bytes, total) {
            if (!controller.signal.aborted && active.current === controller) onCheck(bytes, total);
          },
        },
      );
      result = 'handoff';
    } catch (error) {
      result =
        error instanceof DOMException && error.name === 'AbortError'
          ? 'cancelled'
          : { error: errorMessage(error) };
    }
    if (active.current !== controller) return;
    active.current = null;
    setTransfer({ key, result });
    return result;
  }

  function cancel(archive: Backup) {
    if (!active.current || transfer?.key !== downloadKey(archive)) return;
    active.current.abort();
    active.current = null;
    setTransfer({ key: transfer.key, result: 'cancelled' });
  }

  return {
    start,
    cancel,
    busy: transfer?.result === 'preparing',
    result: (archive: Backup) =>
      transfer && archive.status === 'completed' && transfer.key === downloadKey(archive)
        ? transfer.result
        : undefined,
  };
}
