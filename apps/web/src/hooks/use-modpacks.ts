import { useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CompareModpackRequest,
  ModpackComparison,
  ModpackDetail,
  ModpackSearch,
  PinModpackRequest,
  Server,
} from '@platter/shared';
import { api } from '@/lib/api-client';
import { queryKeys } from '@/lib/query';

const catalog = '/modpacks/modrinth';

export function useModpackSearch(term: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['modpacks', 'modrinth', term],
    queryFn: ({ pageParam, signal }) =>
      api.get<ModpackSearch>(catalog, {
        signal,
        query: { q: term || undefined, offset: pageParam, limit: 6 },
      }),
    initialPageParam: 0,
    getNextPageParam: ({ offset, limit, total }) =>
      offset + limit < total && offset + limit <= 5000 ? offset + limit : undefined,
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

// A choice is deliberate. Never substitute a new default release on window focus.
export function useChooseModpack() {
  return useMutation({
    mutationFn: ({ project, requestedVersion }: { project: string; requestedVersion?: string }) =>
      api.get<ModpackDetail>(`${catalog}/${encodeURIComponent(project)}`, {
        query: { requestedVersion },
      }),
  });
}

export function useModpackVersions(server: Server, checkOnOpen = false) {
  const { MODRINTH_MODPACK, MODRINTH_VERSION, VERSION, MODRINTH_LOADER } = server.variables;
  // A request is scoped to the configuration the operator actually saw.
  // The generation separates explicit checks, including a retry of the same ID.
  const config = JSON.stringify([
    server.id,
    MODRINTH_MODPACK,
    MODRINTH_VERSION,
    VERSION,
    MODRINTH_LOADER,
  ]);
  const [request, setRequest] = useState<
    | {
        config: string;
        requestedVersion?: string;
        generation: number;
      }
    | undefined
  >(() => (checkOnOpen ? { config, generation: 1 } : undefined));
  const active = request?.config === config ? request : undefined;
  const requestedVersion = active?.requestedVersion;
  const versions = useQuery({
    queryKey: [
      ...queryKeys.servers.modpack(server.id),
      'versions',
      config,
      requestedVersion,
      active?.generation,
    ],
    queryFn: ({ signal }) =>
      api.get<ModpackDetail>(`/servers/${server.id}/modpack/versions`, {
        signal,
        ...(requestedVersion && { query: { requestedVersion } }),
      }),
    enabled: !!active,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  return {
    ...versions,
    requestedVersion,
    configChanged: !!request && !active,
    run(version?: string) {
      setRequest((prev) => ({
        config,
        requestedVersion: version,
        generation: (prev?.generation ?? 0) + 1,
      }));
    },
  };
}

/** Explicit transfer only. A target change drops this observer and aborts the request. */
export function usePackComparison(serverId: string, input: CompareModpackRequest) {
  const client = useQueryClient();
  const queryKey = [...queryKeys.servers.modpack(serverId), 'compare', input] as const;
  const result = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.post<ModpackComparison>(`/servers/${serverId}/modpack/compare`, input, { signal }),
    enabled: false,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    networkMode: 'always',
  });
  return {
    ...result,
    cancel: () => client.cancelQueries({ queryKey, exact: true }),
    dismiss: () => client.resetQueries({ queryKey, exact: true }),
  };
}

export function usePinModpack(server: Server) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (target: Omit<PinModpackRequest, 'expectedVersion'>) =>
      api.post<Server>(`/servers/${server.id}/modpack/version`, {
        ...target,
        expectedVersion: server.variables.MODRINTH_VERSION || null,
      }),
    onError: () => {
      // A concurrent edit can make the reviewed pin stale. Refresh it before another check.
      void client.invalidateQueries({ queryKey: queryKeys.servers.detail(server.id), exact: true });
    },
    onSuccess: async (updated) => {
      const queryKey = queryKeys.servers.detail(server.id);
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, updated);
      void client.invalidateQueries({ queryKey: queryKeys.servers.lists });
    },
  });
}
