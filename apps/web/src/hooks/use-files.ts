import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import type {
  FileEntry,
  ListFilesResponse,
  ReadFileResponse,
  WriteFileRequest,
} from '@platter/shared';
import { api } from '@/lib/api-client.js';
import { startDownload } from '@/lib/download.js';
import { queryKeys } from '@/lib/query.js';

export type { ReadFileResponse };
export type WriteFileInput = WriteFileRequest;

/**
 * The file manager for one server.
 *
 * Paths are plain strings throughout — the API's `serverPathSchema` normalises and
 * traversal-checks them server-side, so the client's only job is to send what the user
 * navigated to. A single-file edit invalidates the enclosing directory. Operations on a
 * subtree also invalidate cached descendants. Only active views refetch.
 */

/** No leading slash, no trailing slash, `''` is the volume root — matches `serverPathSchema`. */
function parentOf(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? '' : filePath.slice(0, index);
}

function invalidateDirs(
  queryClient: ReturnType<typeof useQueryClient>,
  serverId: string,
  dirs: Iterable<string>,
) {
  for (const dir of new Set(dirs)) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.files.list(serverId, dir) });
  }
}

export const FILE_PAGE_SIZE = 100;

export interface FileListOptions {
  offset: number;
  sort: 'name' | 'size' | 'modified';
  direction: 'asc' | 'desc';
  search?: string;
}

/** The directory key stays a prefix so writes invalidate every page and sort in this folder. */
export function useFileList(
  serverId: string,
  path: string,
  options: FileListOptions = { offset: 0, sort: 'name', direction: 'asc' },
  enabled = true,
): UseQueryResult<ListFilesResponse> {
  const page = { ...options, limit: FILE_PAGE_SIZE };
  return useQuery({
    queryKey: [...queryKeys.files.list(serverId, path), page],
    queryFn: ({ signal }) =>
      api.get<ListFilesResponse>(`/servers/${serverId}/files`, {
        query: { path, ...page },
        signal,
      }),
    enabled,
    staleTime: 0,
    gcTime: 60_000,
  });
}

export function useFileContent(
  serverId: string,
  path: string,
  options: { enabled?: boolean } = {},
): UseQueryResult<ReadFileResponse> {
  return useQuery({
    queryKey: queryKeys.files.content(serverId, path),
    queryFn: ({ signal }) =>
      api.get<ReadFileResponse>(`/servers/${serverId}/files/content`, { query: { path }, signal }),
    enabled: options.enabled ?? true,
    staleTime: 0,
    refetchOnMount: 'always',
  });
}

/** Not optimistic: a save that silently "succeeded" and then bounced would cost real work. */
export function useWriteFile(
  serverId: string,
): UseMutationResult<FileEntry, Error, WriteFileInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: WriteFileInput) =>
      api.put<FileEntry>(`/servers/${serverId}/files/content`, input),
    onSuccess: async (entry, { path, content }) => {
      const queryKey = queryKeys.files.content(serverId, path);
      // A read started before this write must not replace the new revision.
      await queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData<ReadFileResponse>(queryKey, {
        path: entry.path,
        content,
        sizeBytes: entry.sizeBytes,
        editable: entry.editable,
        sha256: entry.sha256,
        truncated: false,
        mimeType: entry.mimeType,
      });
    },
    onSettled: (_entry, _error, { path }) =>
      invalidateDirs(queryClient, serverId, [parentOf(path)]),
  });
}

export function useCreateDirectory(serverId: string): UseMutationResult<FileEntry, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (path: string) =>
      api.post<FileEntry>(`/servers/${serverId}/files/directories`, { path }),
    onSuccess: (_entry, path) => invalidateDirs(queryClient, serverId, [parentOf(path)]),
  });
}

export interface RenamePathInput {
  from: string;
  to: string;
}

// A rename may move the entry to another page, out of a search or across folders.
// Re-read the server's ordering instead of rewriting one cached page in place.
export function useRenamePath(
  serverId: string,
): UseMutationResult<FileEntry, Error, RenamePathInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ from, to }: RenamePathInput) =>
      api.post<FileEntry>(`/servers/${serverId}/files/rename`, { from, to }),
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.all(serverId) }),
  });
}

export interface CopyPathInput {
  from: string;
  to: string;
}

export function useCopyPath(serverId: string): UseMutationResult<FileEntry, Error, CopyPathInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ from, to }: CopyPathInput) =>
      api.post<FileEntry>(`/servers/${serverId}/files/copy`, { from, to }),
    onSuccess: (_entry, { to }) => invalidateDirs(queryClient, serverId, [parentOf(to)]),
  });
}

export interface DeletePathsResult {
  deleted: string[];
}

/** Not optimistic: deletion is destructive, and "undo by re-adding to the list" is not
 *  actually a rollback of anything that happened on disk. */
export function useDeletePaths(
  serverId: string,
): UseMutationResult<DeletePathsResult, Error, string[]> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paths: string[]) =>
      api.post<DeletePathsResult>(`/servers/${serverId}/files/delete`, { paths }),
    // A folder deletion also affects cached descendants and file editors.
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.all(serverId) }),
  });
}

export interface CompressPathsInput {
  paths: string[];
  destination?: string;
}

export function useCompressPaths(
  serverId: string,
): UseMutationResult<FileEntry, Error, CompressPathsInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ paths, destination }: CompressPathsInput) =>
      api.post<FileEntry>(`/servers/${serverId}/files/compress`, { paths, destination }),
    onSuccess: (entry) => invalidateDirs(queryClient, serverId, [parentOf(entry.path)]),
  });
}

export interface ExtractArchiveInput {
  path: string;
  destination?: string;
}

export function useExtractArchive(
  serverId: string,
): UseMutationResult<FileEntry, Error, ExtractArchiveInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ path, destination }: ExtractArchiveInput) =>
      api.post<FileEntry>(`/servers/${serverId}/files/extract`, {
        path,
        destination: destination ?? '',
      }),
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: queryKeys.files.all(serverId) }),
  });
}

export interface UploadFileInput {
  /** Destination folder; `''` is the volume root. */
  path: string;
  file: File;
}

export function useUploadFile(
  serverId: string,
): UseMutationResult<FileEntry, Error, UploadFileInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ path, file }: UploadFileInput) => {
      const body = new FormData();
      body.append('file', file);
      return api.post<FileEntry>(`/servers/${serverId}/files/upload`, body, { query: { path } });
    },
    onSuccess: (_entry, { path }) => invalidateDirs(queryClient, serverId, [path]),
  });
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/**
 * Retained for the audit export. Files and backups use startDownload instead.
 * Fetches an authenticated binary resource, bypassing `api.request` on purpose: it decodes
 * every non-JSON response as UTF-8 text, which corrupts a gzip archive or a binary file.
 * The API only accepts a Bearer token or an API key (see `plugins/auth.ts`), never a plain
 * cookie, so a bare `<a href>` to the API cannot authenticate — this attaches the token by
 * hand the same way `api-client.ts`'s own `stream()` does for SSE.
 */
export async function fetchAuthenticatedBlob(
  path: string,
  query: Record<string, string | number | boolean | undefined | null> | undefined,
  fallbackName: string,
): Promise<{ blob: Blob; filename: string }> {
  const signal = api.sessionSignal;
  const token = api.accessToken;
  signal.throwIfAborted();
  const headers = new Headers();
  if (token) headers.set('authorization', `Bearer ${token}`);
  const response = await fetch(api.url(path, query), { headers, credentials: 'include', signal });
  signal.throwIfAborted();
  if (!response.ok) throw new Error('Download failed. Try again.');

  const blob = await response.blob();
  api.checkSession();
  signal.throwIfAborted();
  const disposition = response.headers.get('content-disposition');
  const match = disposition ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition) : null;
  const filename = match?.[1] ? decodeURIComponent(match[1]) : fallbackName;
  return { blob, filename };
}

/** Saves a blob the way a normal `<a download>` would, without ever adding one to the DOM. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function useDownloadFile(serverId: string): UseMutationResult<void, Error, string> {
  return useMutation({
    mutationFn: (path: string) =>
      startDownload(`/servers/${serverId}/files/download-grant`, { path }),
  });
}
