import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import { type z } from 'zod';
import {
  type updateScheduleRequestSchema,
  type CreateScheduleRequest,
  type Schedule,
} from '@platter/shared';
import { api } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';

/** `updateScheduleRequestSchema` has no exported named type; inferred rather than hand-typed. */
type UpdateScheduleRequest = z.infer<typeof updateScheduleRequestSchema>;

// Only a GET result carries a fresh server clock. Local cache patches drop it
// and invalidate the list immediately, so an older timestamp cannot be reused.
interface ScheduleList {
  data: Schedule[];
  serverTime?: string;
}

// One timer for the visible list. Re-renders must not postpone a due check,
// so measure the wake-up from the response time, not each render's clock.
export function scheduleRefreshDelay(
  rows: readonly Schedule[],
  receivedAt: number,
  serverTime?: string,
): number | false {
  // nextRunAt and serverTime share a clock. Older APIs lack this reference.
  const stamp = Date.parse(serverTime ?? '');
  const now = Number.isFinite(stamp) ? stamp : receivedAt;
  let delay = Infinity;
  for (const row of rows) {
    if (row.lastRunStatus === 'running') return 3000;
    if (!row.enabled || !row.nextRunAt) continue;
    const due = Date.parse(row.nextRunAt) - now;
    if (!Number.isFinite(due)) continue;
    // Give the scheduler time to claim the job. An already overdue timestamp
    // (including a clock difference) must never spin the browser in a tight loop.
    delay = Math.min(delay, due > 0 ? due + 1000 : 30000);
  }
  return Number.isFinite(delay) ? Math.min(delay, 2147483647) : false;
}

export function useSchedules(serverId: string, enabled = true): UseQueryResult<ScheduleList> {
  return useQuery({
    queryKey: queryKeys.schedules.all(serverId),
    queryFn: ({ signal }) => api.get<ScheduleList>(`/servers/${serverId}/schedules`, { signal }),
    enabled,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state }) =>
      state.status === 'success' && state.data
        ? scheduleRefreshDelay(state.data.data, state.dataUpdatedAt, state.data.serverTime)
        : false,
    refetchIntervalInBackground: false,
  });
}

/** Not optimistic — `nextRunAt` is computed server-side from the cron and timezone, and
 *  guessing it client-side would just be wrong for anything but the simplest expression. */
export function useCreateSchedule(
  serverId: string,
): UseMutationResult<Schedule, Error, CreateScheduleRequest> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateScheduleRequest) =>
      api.post<Schedule>(`/servers/${serverId}/schedules`, body),
    onSuccess: (schedule) => {
      queryClient.setQueryData<{ data: Schedule[] }>(
        queryKeys.schedules.all(serverId),
        (previous) => ({
          data: previous ? [schedule, ...previous.data] : [schedule],
        }),
      );
    },
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all(serverId) }),
  });
}

// Capture the displayed definition at activation. A background refresh must
// never substitute a newer revision for an already confirmed action.
export interface ScheduleTarget {
  scheduleId: string;
  revision?: string;
}

function condition(revision?: string) {
  return revision ? { headers: { 'X-Platter-Schedule-Revision': revision } } : undefined;
}

export interface UpdateScheduleInput extends ScheduleTarget {
  patch: UpdateScheduleRequest;
}

/** Not optimistic for the general case — changing the cron or action also moves
 *  `nextRunAt`, which this client cannot recompute correctly (see `computeNextRun` on the
 *  API side, which understands real cron semantics and timezones). */
export function useUpdateSchedule(
  serverId: string,
): UseMutationResult<Schedule, Error, UpdateScheduleInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ scheduleId, revision, patch }: UpdateScheduleInput) =>
      api.patch<Schedule>(
        `/servers/${serverId}/schedules/${scheduleId}`,
        patch,
        condition(revision),
      ),
    onSuccess: (schedule) => {
      queryClient.setQueryData<{ data: Schedule[] }>(
        queryKeys.schedules.all(serverId),
        (previous) =>
          previous
            ? { data: previous.data.map((row) => (row.id === schedule.id ? schedule : row)) }
            : previous,
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all(serverId) }),
  });
}

export interface ToggleScheduleInput extends ScheduleTarget {
  enabled: boolean;
}

// A previous-list rollback can undo a running marker or a different row's
// result. Let the server supply the switch state and recalculated next time.
export function useToggleSchedule(
  serverId: string,
): UseMutationResult<Schedule, Error, ToggleScheduleInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ scheduleId, revision, enabled }: ToggleScheduleInput) =>
      api.patch<Schedule>(
        `/servers/${serverId}/schedules/${scheduleId}`,
        { enabled },
        condition(revision),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all(serverId) }),
  });
}

export function useDeleteSchedule(
  serverId: string,
): UseMutationResult<{ ok: true }, Error, ScheduleTarget> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ scheduleId, revision }: ScheduleTarget) =>
      api.delete<{ ok: true }>(`/servers/${serverId}/schedules/${scheduleId}`, condition(revision)),
    onSuccess: (_result, { scheduleId }) => {
      queryClient.setQueryData<{ data: Schedule[] }>(
        queryKeys.schedules.all(serverId),
        (current) =>
          current ? { data: current.data.filter((row) => row.id !== scheduleId) } : current,
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all(serverId) }),
  });
}

// A 202 means that the running marker is committed. Retire any earlier
// list response and keep the mutation pending through the first fresh read.
// The job can already have finished by then. Only the GET reports its result.
export function useRunScheduleNow(
  serverId: string,
): UseMutationResult<{ ok: true }, Error, ScheduleTarget & { confirmUnknownAt?: string | null }> {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.schedules.all(serverId);
  return useMutation({
    mutationKey: [...queryKey, 'run'],
    mutationFn: ({ scheduleId, revision, confirmUnknownAt }) =>
      api.post<{ ok: true }>(
        `/servers/${serverId}/schedules/${scheduleId}/run`,
        confirmUnknownAt === undefined ? undefined : { confirmUnknownAt },
        condition(revision),
      ),
    onSuccess: async (_, { scheduleId }) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<{ data: Schedule[] }>(queryKey, (current) =>
        current
          ? {
              data: current.data.map((row) =>
                row.id === scheduleId
                  ? { ...row, lastRunStatus: 'running', lastRunError: null, lastRunAt: null }
                  : row,
              ),
            }
          : current,
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
}
