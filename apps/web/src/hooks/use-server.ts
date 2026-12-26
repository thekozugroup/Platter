import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import { type z } from 'zod';
import {
  type upsertSubuserRequestSchema,
  type PowerAction,
  type Server,
  type ServerModpack,
  type UpdateSubuserRequest,
  type ServerStats,
  type ServerSubuser,
  type UpdateServerRequest,
} from '@platter/shared';
import { api } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';
import { networkKeys } from './use-network.js';

/**
 * Everything about one server: detail, power, reinstall, delete, subusers.
 *
 * Optimism is applied only to the two fields that are pure metadata flips with no way to
 * fail short of a network error — a rename and the autostart/autorestart booleans. Power,
 * delete and reinstall all take real, observable time on the node and are never faked: the
 * mutation stays pending until the API actually answers.
 */

// `upsertSubuserRequestSchema` has no exported named type in `@platter/shared`; inferring
// from the schema itself (rather than hand-typing the shape) keeps this from drifting.
type UpsertSubuserRequest = z.infer<typeof upsertSubuserRequestSchema>;

export function useServer(serverId: string | undefined): UseQueryResult<Server> {
  return useQuery({
    queryKey: queryKeys.servers.detail(serverId ?? ''),
    queryFn: () => api.get<Server>(`/servers/${serverId}`),
    enabled: Boolean(serverId),
  });
}

/**
 * The published modpack a server runs, with its own artwork.
 *
 * A separate request from the server itself, because answering it means asking Modrinth or
 * Feed the Beast, and the dashboard has to paint whether or not they are reachable. Cached
 * hard for the same reason a pack's artwork is: it is the same picture today as yesterday,
 * and an unresolved pack is not an error — the server keeps the game's mark.
 */
export function useServerModpack(
  serverId: string | undefined,
): UseQueryResult<{ modpack: ServerModpack | null }> {
  return useQuery({
    queryKey: queryKeys.servers.modpack(serverId ?? ''),
    queryFn: () => api.get<{ modpack: ServerModpack | null }>(`/servers/${serverId}/modpack`),
    enabled: Boolean(serverId),
    staleTime: 6 * 60 * 60 * 1000,
    gcTime: 12 * 60 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export interface UseServerStatsOptions {
  /** Off by default — most screens get live stats from `useConsole`'s socket instead. */
  refetchInterval?: number | false;
  enabled?: boolean;
}

export function useServerStats(
  serverId: string | undefined,
  options: UseServerStatsOptions = {},
): UseQueryResult<ServerStats> {
  return useQuery({
    queryKey: queryKeys.servers.stats(serverId ?? ''),
    queryFn: ({ signal }) => api.get<ServerStats>(`/servers/${serverId}/stats`, { signal }),
    enabled: Boolean(serverId) && (options.enabled ?? true),
    refetchInterval: options.refetchInterval ?? false,
  });
}

type SettingsPatch = UpdateServerRequest & { expectedSettingsRevision: string };
type OptimisticEdit = { previous: Server; optimistic: Server | undefined } | undefined;

/** Name and startup switches update optimistically. Other settings only
 * appear in the cache once the API has checked permissions and limits. */
export function useUpdateServer(
  serverId: string,
): UseMutationResult<Server, Error, SettingsPatch, OptimisticEdit> {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.servers.detail(serverId);
  return useMutation<Server, Error, SettingsPatch, OptimisticEdit>({
    mutationFn: (body) => {
      if (!body.expectedSettingsRevision) throw new Error('Refresh before saving server settings.');
      return api.patch<Server>(`/servers/${serverId}`, body);
    },
    onMutate: async ({ expectedSettingsRevision, name, autoStart, autoRestart }) => {
      if (name === undefined && autoStart === undefined && autoRestart === undefined) return;
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Server>(queryKey);
      if (!previous || previous.settingsRevision !== expectedSettingsRevision) return;
      const optimistic = queryClient.setQueryData<Server>(queryKey, {
        ...previous,
        ...(name !== undefined && { name }),
        ...(autoStart !== undefined && { autoStart }),
        ...(autoRestart !== undefined && { autoRestart }),
      });
      return { previous, optimistic };
    },
    onError: (_error, _body, context) => {
      // A later refresh might have removed access or changed the server.
      if (context?.optimistic && queryClient.getQueryData(queryKey) === context.optimistic) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSuccess: (server, body) => {
      if (
        queryClient.getQueryData<Server>(queryKey)?.settingsRevision ===
        body.expectedSettingsRevision
      ) {
        queryClient.setQueryData(queryKey, server);
      }
    },
    onSettled: (_server, _error, body) => {
      void queryClient.invalidateQueries({ queryKey });
      const addressChanged =
        body.name !== undefined ||
        body.variables?.SERVER_PUBLIC_IP !== undefined ||
        (body.variables?.VERSION !== undefined &&
          queryClient.getQueryData<Server>(queryKey)?.blueprintKey === 'minecraft-bedrock');
      if (addressChanged) {
        // A previous address may point to a different machine. Remove it
        // immediately, including on a conflict with another operator.
        void queryClient.resetQueries({ queryKey: networkKeys.address(serverId), exact: true });
        void queryClient.resetQueries({ queryKey: networkKeys.reachability(serverId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.servers.lists });
      }
    },
  });
}

export function useDeleteServer(): UseMutationResult<{ id: string; deleted: true }, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (serverId: string) =>
      api.delete<{ id: string; deleted: true }>(`/servers/${serverId}`),
    onSuccess: (result) => {
      queryClient.removeQueries({ queryKey: queryKeys.servers.detail(result.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.all });
    },
  });
}

export function useReinstallServer(serverId: string): UseMutationResult<Server, Error, void> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<Server>(`/servers/${serverId}/reinstall`),
    onSuccess: (server) => queryClient.setQueryData(queryKeys.servers.detail(serverId), server),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.detail(serverId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.all });
    },
  });
}

export interface PowerActionInput {
  action: PowerAction;
  /** Skip the graceful stop and go straight to the signal. */
  force?: boolean;
}

/**
 * Never optimistic. A server takes real seconds to start or stop, and pretending the status
 * flipped the instant the button was pressed is a lie the console and the status pill would
 * immediately contradict.
 */
export function usePowerAction(
  serverId: string,
): UseMutationResult<Server, Error, PowerActionInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ action, force = false }: PowerActionInput) =>
      api.post<Server>(`/servers/${serverId}/power`, { action, force }),
    onSuccess: (server) => queryClient.setQueryData(queryKeys.servers.detail(serverId), server),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.detail(serverId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.stats(serverId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.all });
    },
  });
}

/** The REST fallback for sending one console command outside the websocket. */
export function useSendCommand(
  serverId: string,
): UseMutationResult<{ accepted: true }, Error, string> {
  return useMutation({
    mutationFn: (command: string) =>
      api.post<{ accepted: true }>(`/servers/${serverId}/command`, { command }),
  });
}

// ---------------------------------------------------------------------------
// Subusers
// ---------------------------------------------------------------------------

export function useSubusers(serverId: string | undefined): UseQueryResult<ServerSubuser[]> {
  return useQuery({
    queryKey: queryKeys.servers.subusers(serverId ?? ''),
    queryFn: () => api.get<ServerSubuser[]>(`/servers/${serverId}/subusers`),
    enabled: Boolean(serverId),
  });
}

export function useAddSubuser(
  serverId: string,
): UseMutationResult<ServerSubuser, Error, UpsertSubuserRequest> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpsertSubuserRequest) =>
      api.post<ServerSubuser>(`/servers/${serverId}/subusers`, body),
    onSuccess: (subuser) => {
      queryClient.setQueryData<ServerSubuser[]>(queryKeys.servers.subusers(serverId), (previous) =>
        previous ? [...previous, subuser] : [subuser],
      );
    },
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.subusers(serverId) }),
  });
}

export type UpdateSubuserInput = UpdateSubuserRequest & { subuserId: string };

/** Only the acknowledged permission set belongs in the access list. */
export function useUpdateSubuserPermissions(
  serverId: string,
): UseMutationResult<ServerSubuser, Error, UpdateSubuserInput> {
  const queryClient = useQueryClient();
  const key = queryKeys.servers.subusers(serverId);
  return useMutation({
    mutationFn: ({ subuserId, ...body }: UpdateSubuserInput) =>
      api.patch<ServerSubuser>(`/servers/${serverId}/subusers/${subuserId}`, body),
    onSuccess: (updated) => {
      queryClient.setQueryData<ServerSubuser[]>(key, (rows) =>
        rows?.map((row) => (row.id === updated.id ? updated : row)),
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });
}

export function useRemoveSubuser(
  serverId: string,
): UseMutationResult<{ id: string; deleted: true }, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (subuserId: string) =>
      api.delete<{ id: string; deleted: true }>(`/servers/${serverId}/subusers/${subuserId}`),
    onSuccess: (result) => {
      queryClient.setQueryData<ServerSubuser[]>(queryKeys.servers.subusers(serverId), (previous) =>
        previous?.filter((subuser) => subuser.id !== result.id),
      );
    },
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers.subusers(serverId) }),
  });
}
