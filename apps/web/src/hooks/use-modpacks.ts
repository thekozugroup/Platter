import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ModpackDetail, ModpackSearch, PinModpackRequest, Server } from '@platter/shared';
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

export function useModpackVersions(server: Server) {
  const { MODRINTH_MODPACK, MODRINTH_VERSION, VERSION, MODRINTH_LOADER } = server.variables;
  return useQuery({
    queryKey: [
      ...queryKeys.servers.modpack(server.id),
      'versions',
      MODRINTH_MODPACK,
      MODRINTH_VERSION,
      VERSION,
      MODRINTH_LOADER,
    ],
    queryFn: ({ signal }) =>
      api.get<ModpackDetail>(`/servers/${server.id}/modpack/versions`, { signal }),
    // Manual check only. Do not resurrect an old comparison on the next visit.
    enabled: false,
    gcTime: 0,
    retry: false,
  });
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
