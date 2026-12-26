import type { ReactNode, RefObject } from 'react';
import {
  Fragment,
  memo,
  useId,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { FileEntry } from '@platter/shared';
import { LIMITS, formatBytes, formatCount, formatRelativeTime } from '@platter/shared';
import { Archive } from 'pixelarticons/react/Archive.js';
import { ArrowDown } from 'pixelarticons/react/ArrowDown.js';
import { ArrowUp } from 'pixelarticons/react/ArrowUp.js';
import { ChevronLeft } from 'pixelarticons/react/ChevronLeft.js';
import { ChevronRight } from 'pixelarticons/react/ChevronRight.js';
import { Search } from 'pixelarticons/react/Search.js';
import { Check } from 'pixelarticons/react/Check.js';
import { Copy } from 'pixelarticons/react/Copy.js';
import { Close } from 'pixelarticons/react/Close.js';
import { Download } from 'pixelarticons/react/Download.js';
import { File as FileIcon } from 'pixelarticons/react/File.js';
import { Folder } from 'pixelarticons/react/Folder.js';
import { FolderPlus } from 'pixelarticons/react/FolderPlus.js';
import { Image as ImageIcon } from 'pixelarticons/react/Image.js';
import { MoreVertical } from 'pixelarticons/react/MoreVertical.js';
import { Music } from 'pixelarticons/react/Music.js';
import { Notes } from 'pixelarticons/react/Notes.js';
import { Upload } from 'pixelarticons/react/Upload.js';
import { Video } from 'pixelarticons/react/Video.js';
import { EmptyState } from '@/components/common/empty-state';
import { ErrorState } from '@/components/common/error-state';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox, checkboxVariants } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldHelper, FieldLabel } from '@/components/ui/field';
import { FileUpload, FileUploadDropzone, FileUploadTrigger } from '@/components/ui/file-upload';
import { Input } from '@/components/ui/input';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  useMenu,
} from '@/components/ui/menu';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import {
  FILE_PAGE_SIZE,
  useDebouncedValue,
  useMediaQuery,
  useCompressPaths,
  useCopyPath,
  useCreateDirectory,
  useDeletePaths,
  useDownloadFile,
  useExtractArchive,
  useFileList,
  useRenamePath,
  useWriteFile,
} from '@/hooks';
import { api, ApiError, errorMessage } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';
import { cn, copyToClipboard } from '@/lib/utils';

/**
 * The file manager for one server's data volume.
 *
 * Paths here are the API's own: relative to the volume root, no leading slash, `''` being the
 * root itself. Nothing in this component invents a path shape the server would then reject.
 *
 * Uploads do not go through `useUploadFile`. That hook uses `fetch`, which reports no progress
 * at all — and a 900 MB world upload showing an indefinite spinner for four minutes is exactly
 * the "endless spinner" this product is meant not to ship. This uses `XMLHttpRequest` for the
 * one thing it still does better than `fetch`: a real `upload.onprogress`. The cache is
 * invalidated by hand afterwards, the same way the hook would have.
 */

const BULK_ACTION =
  'h-auto min-h-(--pl-hit-target) max-w-full rounded-button px-(--pl-space-xs) py-0.5 text-subhead font-medium whitespace-normal wrap-anywhere md:min-h-11 md:px-4 md:py-2';
const ACTION = 'h-11 rounded-button px-4 text-subhead font-medium';

/** Archives the API can actually extract. Anything else gets a disabled item with a reason. */
export const ARCHIVE_PATTERN = /\.(tar|tar\.gz|tgz|zip|mcworld|mcpack|mcaddon|mctemplate)$/i;
const IMAGE_PATTERN = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const AUDIO_PATTERN = /\.(mp3|ogg|wav|flac|m4a)$/i;
const VIDEO_PATTERN = /\.(mp4|webm|mkv|mov)$/i;
const TEXT_PATTERN =
  /\.(txt|log|properties|ya?ml|json|toml|ini|cfg|conf|md|sh|env|lock|list|mcmeta)$/i;

const MAX_CONCURRENT_UPLOADS = 3;

type SortKey = 'name' | 'size' | 'modified';
type SortDirection = 'asc' | 'desc';

interface UploadTask {
  id: string;
  name: string;
  size: number;
  loaded: number;
  status: 'uploading' | 'done' | 'failed';
  error?: string;
  abort: () => void;
  conflict?: { file: File; directory: string };
}

// ---------------------------------------------------------------------------------------
// Path helpers — the API's shape, not the browser's
// ---------------------------------------------------------------------------------------

function joinPath(directory: string, name: string): string {
  return directory === '' ? name : `${directory}/${name}`;
}

function parentOf(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? '' : filePath.slice(0, index);
}

function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

/** `world.tar.gz` -> `world (copy).tar.gz`; `server` -> `server (copy)`. */
function duplicateName(name: string): string {
  const compound = /\.(tar\.gz|tar\.bz2|tar\.xz)$/i.exec(name);
  if (compound) return `${name.slice(0, compound.index)} (copy)${compound[0]}`;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return `${name} (copy)`;
  return `${name.slice(0, dot)} (copy)${name.slice(dot)}`;
}

function iconFor(entry: FileEntry) {
  if (entry.type === 'directory') return Folder;
  if (ARCHIVE_PATTERN.test(entry.name) || /\.(jar|rar|7z|bz2|tbz2|xz|txz)$/i.test(entry.name))
    return Archive;
  if (IMAGE_PATTERN.test(entry.name)) return ImageIcon;
  if (AUDIO_PATTERN.test(entry.name)) return Music;
  if (VIDEO_PATTERN.test(entry.name)) return Video;
  if (TEXT_PATTERN.test(entry.name)) return Notes;
  return FileIcon;
}

/**
 * Whether the text editor can open this. The API's own `editable` flag is authoritative —
 * it has seen the bytes — and the extension list is only a fallback for entries where the
 * driver could not decide.
 */
export function isEditable(entry: FileEntry): boolean {
  if (entry.type !== 'file') return false;
  return entry.editable || TEXT_PATTERN.test(entry.name);
}

// ---------------------------------------------------------------------------------------
// Upload transport
// ---------------------------------------------------------------------------------------

interface UploadHandle {
  promise: Promise<void>;
  abort: () => void;
}

class UploadConflict extends Error {}

function uploadFile(
  serverId: string,
  directory: string,
  file: File,
  replace: boolean,
  onProgress: (loaded: number) => void,
): UploadHandle {
  const request = new XMLHttpRequest();
  const promise = new Promise<void>((resolve, reject) => {
    const body = new FormData();
    body.append('file', file);

    request.open(
      'POST',
      api.url(`/servers/${serverId}/files/upload`, {
        path: directory,
        createOnly: replace ? undefined : true,
      }),
    );
    request.withCredentials = true;
    const token = api.accessToken;
    if (token) request.setRequestHeader('authorization', `Bearer ${token}`);

    request.upload.addEventListener('progress', (event) => {
      // XHR counts the multipart headers and boundaries, which can be
      // larger than the file. Project the wire fraction onto the file size.
      if (!event.lengthComputable || event.total <= 0) return;
      const fraction = Math.min(1, Math.max(0, event.loaded / event.total));
      onProgress(Math.floor(file.size * fraction));
    });
    request.addEventListener('load', () => {
      if (request.status >= 200 && request.status < 300) {
        onProgress(file.size);
        resolve();
        return;
      }
      // The API answers with its standard error envelope; surface its message, not the status.
      let conflict = false;
      let message = `The server refused the upload (HTTP ${request.status}).`;
      try {
        const parsed: unknown = JSON.parse(request.responseText);
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'error' in parsed &&
          typeof (parsed as { error: { message?: unknown } }).error.message === 'string'
        ) {
          const detail = (parsed as { error: { message: string; code?: string } }).error;
          message = detail.message;
          conflict = detail.code === 'already_exists';
        }
      } catch {
        // Not JSON — a proxy or gateway answered. The status-derived message stands.
      }
      reject(
        request.status === 409 && !replace && conflict
          ? new UploadConflict(message)
          : new Error(message),
      );
    });
    request.addEventListener('error', () =>
      reject(new Error('The connection dropped before the upload finished.')),
    );
    request.addEventListener('abort', () => reject(new Error('Upload cancelled.')));
    request.send(body);
  });

  return { promise, abort: () => request.abort() };
}

// ---------------------------------------------------------------------------------------

export interface FileBrowserProps {
  serverId: string;
  serverName: string;
  /** The folder being shown. `''` is the volume root. */
  path: string;
  onNavigate: (path: string) => void;
  /** Opens a file in the editor. Only called for entries the editor can handle. */
  onOpenFile: (entry: FileEntry) => void;
  canWrite: boolean;
  canDelete: boolean;
  /**
   * Why writing is off, when it is off for a reason worth naming. `'permission'` is the
   * only one this component explains, because it is the only one the reader can act on —
   * a suspended server is explained by the page, which knows which of the two states it is
   * in and says so once.
   */
  readOnlyReason?: 'permission' | null;
  className?: string;
}

export function FileBrowser(props: FileBrowserProps) {
  return <ServerFiles key={props.serverId} {...props} />;
}

// Uploads belong to the server. Their destinations stay fixed when the operator changes folders.
function ServerFiles(props: FileBrowserProps) {
  const { serverId, serverName, path, canWrite, onNavigate, className } = props;
  const queryClient = useQueryClient();
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [replacing, setReplacing] = useState<UploadTask | null>(null);

  // -- uploads ---------------------------------------------------------------------------

  const queueRef = useRef<Array<() => void>>([]);
  const activeRef = useRef(0);
  const changedFolders = useRef(new Set<string>());
  const lastRefresh = useRef(0);

  const pump = useCallback(() => {
    while (activeRef.current < MAX_CONCURRENT_UPLOADS && queueRef.current.length > 0) {
      const next = queueRef.current.shift();
      if (!next) break;
      activeRef.current += 1;
      next();
    }
  }, []);

  const startUploads = useCallback(
    (files: File[], replace = false) => {
      if (!canWrite || files.length === 0) return false;
      if (!api.accessToken) {
        toast.create({
          title: 'Upload not started',
          description: 'Your session is being refreshed. Try the upload again in a moment.',
          type: 'error',
        });
        return false;
      }

      for (const file of files) {
        const id = `${file.name}-${file.size}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

        const run = () => {
          const handle = uploadFile(serverId, path, file, replace, (loaded) => {
            setUploads((previous) =>
              previous.map((task) => (task.id === id ? { ...task, loaded } : task)),
            );
          });

          setUploads((previous) =>
            previous.map((task) => (task.id === id ? { ...task, abort: handle.abort } : task)),
          );

          handle.promise
            .then(() => {
              setUploads((previous) =>
                previous.map((task) =>
                  task.id === id ? { ...task, status: 'done', loaded: file.size } : task,
                ),
              );
              changedFolders.current.add(path);
              void queryClient.invalidateQueries({
                queryKey: queryKeys.files.content(serverId, joinPath(path, file.name)),
              });
            })
            .catch((cause: unknown) => {
              setUploads((previous) =>
                previous.map((task) =>
                  task.id === id
                    ? {
                        ...task,
                        status: 'failed',
                        error: errorMessage(cause),
                        ...(cause instanceof UploadConflict
                          ? { conflict: { file, directory: path } }
                          : {}),
                      }
                    : task,
                ),
              );
            })
            .finally(() => {
              activeRef.current -= 1;
              pump();
              // Uploading a region can finish many files per second. Refresh
              // periodically during long transfers, and once as the queue drains.
              if (activeRef.current === 0 || Date.now() - lastRefresh.current > 1500) {
                for (const folder of changedFolders.current) {
                  void queryClient.invalidateQueries({
                    queryKey: queryKeys.files.list(serverId, folder),
                  });
                }
                changedFolders.current.clear();
                lastRefresh.current = Date.now();
              }
            });
        };

        setUploads((previous) => [
          ...previous,
          {
            id,
            name: file.name,
            size: file.size,
            loaded: 0,
            status: 'uploading',
            abort: () => {
              queueRef.current = queueRef.current.filter((queued) => queued !== run);
              setUploads((tasks) => tasks.filter((task) => task.id !== id));
            },
          },
        ]);
        queueRef.current.push(run);
      }
      pump();
      return true;
    },
    [canWrite, path, pump, queryClient, serverId],
  );

  const uploadStatus = useRef<HTMLHeadingElement>(null);
  const replaceTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setReplacing(null);
  }, [path, canWrite]);
  const activeUploads = uploads.filter((task) => task.status === 'uploading');

  const replacement = canWrite && replacing?.conflict?.directory === path ? replacing : null;
  return (
    <div className={cn('flex min-w-0 flex-col gap-4', className)}>
      <PathBreadcrumbs onNavigate={onNavigate} path={path} serverName={serverName} />
      {/* ---- upload queue ---- */}
      {uploads.length > 0 ? (
        <section
          aria-label="Uploads"
          className="flex flex-col gap-2 rounded-md border border-separator-strong p-3"
        >
          <div className="flex items-center justify-between gap-3">
            <h3
              ref={uploadStatus}
              tabIndex={-1}
              className="font-sans text-subhead font-semibold text-label"
            >
              {activeUploads.length > 0
                ? `Uploading ${formatCount(activeUploads.length, 'file')}`
                : 'Uploads'}
            </h3>
            <Button
              className="h-11 px-3 text-caption"
              onClick={() =>
                setUploads((previous) => previous.filter((t) => t.status === 'uploading'))
              }
              variant="ghost"
            >
              Clear finished
            </Button>
          </div>
          <ul className="flex flex-col gap-3">
            {uploads.map((task) => {
              const percent = task.size > 0 ? Math.round((task.loaded / task.size) * 100) : 0;
              return (
                <li className="flex flex-col gap-1" key={task.id}>
                  <div className="flex items-center gap-3">
                    <span
                      className="min-w-0 flex-1 truncate text-footnote text-label"
                      title={task.name}
                    >
                      {task.name}
                    </span>
                    <span className="tabular shrink-0 font-mono text-caption text-label-secondary">
                      {task.status === 'uploading'
                        ? `${formatBytes(task.loaded)} / ${formatBytes(task.size)}`
                        : task.status === 'done'
                          ? formatBytes(task.size)
                          : 'Failed'}
                    </span>
                    {task.status === 'uploading' ? (
                      <Button
                        aria-label={`Cancel uploading ${task.name}`}
                        className="hit-target size-8 shrink-0"
                        onClick={() => task.abort()}
                        size="icon-md"
                        variant="ghost"
                      >
                        <Close aria-hidden />
                      </Button>
                    ) : null}
                  </div>
                  {task.status === 'uploading' ? (
                    <Progress
                      aria-label={`${task.name} upload progress`}
                      className="gap-0"
                      max={100}
                      value={percent}
                    />
                  ) : null}
                  {task.status === 'failed' ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-subhead text-danger wrap-anywhere" role="alert">
                        {task.error}
                      </p>
                      {canWrite && task.conflict?.directory === path ? (
                        <Button
                          variant="outline"
                          className={ACTION}
                          aria-label={`Replace file ${task.name}`}
                          onClick={(event) => {
                            replaceTrigger.current = event.currentTarget;
                            setReplacing(task);
                          }}
                        >
                          Replace file
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p aria-live="polite" className="sr-only" role="status">
            {activeUploads.length === 0
              ? 'All uploads finished.'
              : `${activeUploads.length} uploads in progress.`}
          </p>
        </section>
      ) : null}

      <FolderBrowser key={path} {...props} startUploads={startUploads} />
      <FileReviewDialog
        action="Replace file"
        finalFocusEl={() =>
          replaceTrigger.current?.isConnected ? replaceTrigger.current : uploadStatus.current
        }
        name={replacement?.name}
        onClose={() => setReplacing(null)}
        onConfirm={() => {
          if (!replacement?.conflict) return;
          if (!startUploads([replacement.conflict.file], true)) return;
          setUploads((tasks) => tasks.filter((task) => task.id !== replacement.id));
          setReplacing(null);
        }}
      />
    </div>
  );
}

// One instance per folder keeps search, page, selection and dialogs local to this path.
const FolderBrowser = memo(function FolderBrowser({
  serverId,
  path,
  onNavigate,
  onOpenFile,
  canWrite,
  canDelete,
  readOnlyReason,
  startUploads,
}: FileBrowserProps & { startUploads: (files: File[]) => void }) {
  const wide = useMediaQuery('(min-width: 768px)');
  const [sort, setSort] = useState<{ key: SortKey; direction: SortDirection }>({
    key: 'name',
    direction: 'asc',
  });
  const [page, setPage] = useState(1);
  const [draft, setDraft] = useState('');
  const search = draft.trim();
  const debounced = useDebouncedValue(search, 300);
  const waiting = search !== '' && search !== debounced;
  const offset = (page - 1) * FILE_PAGE_SIZE;
  const listing = useFileList(
    serverId,
    path,
    {
      offset,
      sort: sort.key,
      direction: sort.direction,
      ...(search ? { search } : {}),
    },
    !waiting,
  );
  const searchBox = useRef<HTMLInputElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  // When a completed archive removes this bar, keyboard users
  // need a visible focus target. Leave pointer use and moved focus alone.
  const archiveButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (button === document.activeElement && button.matches(':focus-visible'))
        status.current?.focus();
    };
  }, []);
  const [selected, setSelected] = useState<ReadonlySet<FileEntry>>(new Set());
  const [renaming, setRenaming] = useState<FileEntry | null>(null);
  const [creating, setCreating] = useState<'file' | 'folder' | null>(null);
  const [deleting, setDeleting] = useState<FileEntry[] | null>(null);
  const extractTrigger = useRef<HTMLElement | null>(null);
  const [subfolder, setSubfolder] = useState('');
  const [extracting, setExtracting] = useState<FileEntry | null>(null);
  const [createError, setCreateError] = useState('');

  const rename = useRenamePath(serverId);
  const createDirectory = useCreateDirectory(serverId);
  const writeFile = useWriteFile(serverId);
  const deletePaths = useDeletePaths(serverId);
  const compress = useCompressPaths(serverId);
  const archiveInFlight = useRef(false);
  const extract = useExtractArchive(serverId);
  const copyPath = useCopyPath(serverId);
  const downloadFile = useDownloadFile(serverId);

  // A cached page may predate a restore or permission change. Wait for the
  // first response for this visit before offering actions on any of its names.
  const data = listing.isSuccess && listing.isFetchedAfterMount && !waiting ? listing.data : null;
  const total = data?.total ?? data?.entries.length ?? 0;
  const pages = Math.max(1, Math.ceil(total / FILE_PAGE_SIZE));
  const outOfRange = !!data && page > pages;
  const busy = waiting || (!data && !listing.isError) || outOfRange;
  // Old, unpaged responses are bounded here too. Never sort a volume in the browser.
  const entries =
    !data || outOfRange
      ? []
      : data.total === undefined
        ? data.entries.slice(offset, offset + FILE_PAGE_SIZE)
        : data.entries.slice(0, FILE_PAGE_SIZE);
  // A refetch can remove a path or replace it with a different entry. Only act on
  // snapshots still present in the visible response, never on a stale path alone.
  const selectedEntries = entries.filter((entry) => selected.has(entry));
  const allSelected = entries.length > 0 && selectedEntries.length === entries.length;
  const visibleDelete =
    canDelete && deleting?.every((entry) => entries.includes(entry)) ? deleting : null;
  const visibleRename = canWrite && renaming && entries.includes(renaming) ? renaming : null;
  const visibleExtract = canWrite && extracting && entries.includes(extracting) ? extracting : null;

  function changePage(next: number, focus = true) {
    setSelected(new Set());
    setRenaming(null);
    setDeleting(null);
    setExtracting(null);
    setPage(next);
    if (focus) status.current?.focus();
  }

  useEffect(() => {
    if (outOfRange && !listing.isFetching) changePage(pages);
  }, [outOfRange, pages, listing.isFetching]);

  function changeSearch(value: string) {
    setDraft(value);
    changePage(1, false);
  }
  function toggleSort(key: SortKey, direction?: SortDirection) {
    setSort({
      key,
      direction:
        direction ??
        (sort.key === key
          ? sort.direction === 'asc'
            ? 'desc'
            : 'asc'
          : key === 'name'
            ? 'asc'
            : 'desc'),
    });
    changePage(1, wide);
  }

  const toggleSelection = useCallback((entry: FileEntry, checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(entry);
      else next.delete(entry);
      return next;
    });
  }, []);
  function selectPage(checked: boolean) {
    setSelected(checked ? new Set(entries) : new Set());
  }

  // -- mutations with shared feedback ----------------------------------------------------

  /**
   * Runs a mutation and reports the outcome, both to the person and to the caller. The
   * boolean matters: a dialog that closes on a failed rename throws away what was typed, and
   * a selection cleared after a failed compress hides the rows the retry needs.
   */
  const runAction = useCallback(
    async (label: string, action: () => Promise<unknown>, success: string): Promise<boolean> => {
      try {
        await action();
        toast.create({ title: success, type: 'success' });
        return true;
      } catch (cause: unknown) {
        toast.create({ title: label, description: errorMessage(cause), type: 'error' });
        return false;
      }
    },
    [],
  );

  // The loading button stays focusable. Guard both entry points synchronously,
  // including repeated activation before React renders the pending state.
  async function createArchive(entry?: FileEntry) {
    const targets = entry ? [entry] : selectedEntries;
    if (!canWrite || !targets.length || archiveInFlight.current || compress.isPending) return;
    archiveInFlight.current = true;
    try {
      const ok = await runAction(
        'Couldn’t create the archive',
        () => compress.mutateAsync({ paths: targets.map((target) => target.path) }),
        entry ? `Compressed ${entry.name}` : 'Archive created in this folder',
      );
      if (ok && !entry) setSelected((current) => (current === selected ? new Set() : current));
    } finally {
      archiveInFlight.current = false;
    }
  }

  const destination = subfolder.trim();
  const existing = entries.map((entry) => entry.name);
  const destinationProblem =
    visibleExtract && destination
      ? nameProblem(
          destination,
          entries.filter((entry) => entry.type !== 'directory').map((entry) => entry.name),
        )
      : null;
  const resetExtract = extract.reset;
  const point = useRef<DOMRect | null>(null);
  function reviewExtract(entry: FileEntry, trigger: HTMLElement | null) {
    extractTrigger.current = trigger;
    const basename = entry.name.replace(ARCHIVE_PATTERN, '').trim();
    setSubfolder(nameProblem(basename) ? 'extracted' : basename);
    resetExtract();
    setExtracting(entry);
  }
  const Row = wide ? FileRow : FileCard;
  const rows = entries.map((entry) => (
    <Row
      key={entry.path}
      entry={entry}
      selected={selected.has(entry)}
      onNavigate={onNavigate}
      onOpenFile={onOpenFile}
      onToggle={toggleSelection}
      point={point}
    />
  ));
  const selectAllId = useId();
  const selectAll = (
    <>
      <Checkbox
        id={selectAllId}
        aria-labelledby={selectAllId + '-label'}
        checked={allSelected ? true : selectedEntries.length > 0 ? 'indeterminate' : false}
        className="hit-target"
        onCheckedChange={({ checked }) => selectPage(checked === true)}
      />
      <span id={selectAllId + '-label'} className="sr-only">
        {allSelected ? 'Clear the selection' : 'Select all items on this page'}
      </span>
    </>
  );

  // -- render ----------------------------------------------------------------------------

  return (
    <>
      {/* ---- toolbar ---- */}
      <FileUpload
        acceptedFiles={[]}
        allowDrop={canWrite}
        className="gap-3"
        maxFileSize={LIMITS.maxUploadBytes}
        maxFiles={50}
        onFileAccept={({ files }) => startUploads(files)}
        onFileReject={({ files }) => {
          for (const rejection of files) {
            toast.create({
              title: `${rejection.file.name} was not uploaded`,
              description: rejection.errors.includes('FILE_TOO_LARGE')
                ? `It is larger than the ${formatBytes(LIMITS.maxUploadBytes)} upload limit. Compress it first, or copy it onto the volume from the host.`
                : 'That file is not accepted here.',
              type: 'error',
            });
          }
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className={ACTION}
              disabled={!canWrite}
              onClick={() => {
                setCreateError('');
                setCreating('folder');
              }}
              variant="outline"
              {...(canWrite || readOnlyReason !== 'permission'
                ? {}
                : { 'aria-describedby': 'files-readonly-hint' })}
            >
              <FolderPlus aria-hidden />
              New folder
            </Button>
            <Button
              className={ACTION}
              disabled={!canWrite}
              onClick={() => {
                setCreateError('');
                setCreating('file');
              }}
              variant="outline"
              {...(canWrite || readOnlyReason !== 'permission'
                ? {}
                : { 'aria-describedby': 'files-readonly-hint' })}
            >
              <FileIcon aria-hidden />
              New file
            </Button>
            <FileUploadTrigger asChild>
              <Button className={ACTION} disabled={!canWrite} variant="outline">
                <Upload aria-hidden />
                Upload
              </Button>
            </FileUploadTrigger>

            {!canWrite && readOnlyReason === 'permission' ? (
              <p className="text-caption text-label-secondary" id="files-readonly-hint">
                Read-only access. Ask the owner for the files.write permission.
              </p>
            ) : null}
          </div>

          <div className="flex min-w-0 max-w-md flex-1 basis-56 flex-wrap items-center gap-3">
            <div className="relative min-w-0 flex-1 basis-56">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-label-secondary"
                aria-hidden
              />
              <Input
                ref={searchBox}
                className="h-11 ps-9 placeholder:text-label-secondary focus-visible:ring-ring/72"
                aria-label="Search this folder"
                type="search"
                autoComplete="off"
                maxLength={128}
                placeholder="Search this folder"
                value={draft}
                onChange={(event) => changeSearch(event.target.value)}
              />
            </div>
            {!wide ? (
              <NativeSelect
                aria-label="Sort files"
                className="max-w-full [&>select]:h-11 [&>select:focus-visible]:ring-ring/72"
                value={`${sort.key}-${sort.direction}`}
                onChange={(event) => {
                  const [key, dir] = event.target.value.split('-');
                  toggleSort(key as SortKey, dir as SortDirection);
                }}
              >
                <NativeSelectOption value="name-asc">Name A–Z</NativeSelectOption>
                <NativeSelectOption value="name-desc">Name Z–A</NativeSelectOption>
                <NativeSelectOption value="size-desc">Largest first</NativeSelectOption>
                <NativeSelectOption value="size-asc">Smallest first</NativeSelectOption>
                <NativeSelectOption value="modified-desc">Newest first</NativeSelectOption>
                <NativeSelectOption value="modified-asc">Oldest first</NativeSelectOption>
              </NativeSelect>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p
            ref={status}
            role="status"
            tabIndex={-1}
            className="scroll-mt-24 rounded-sm text-subhead text-label-secondary tabular focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {busy
              ? waiting
                ? 'Searching this folder…'
                : 'Reading the folder…'
              : data && total > 0
                ? `${(offset + 1).toLocaleString()}–${(offset + entries.length).toLocaleString()} of ${formatCount(total, search ? 'match' : 'item', search ? 'matches' : 'items')}`
                : data
                  ? search
                    ? 'No matches'
                    : '0 items'
                  : ''}
            {data?.unavailable ? ` · ${data.unavailable.toLocaleString()} unavailable` : ''}
          </p>
          {!busy && pages > 1 ? (
            <FilePager page={page} pages={pages} onChange={changePage} />
          ) : null}
        </div>
        {/*
          The whole listing is the drop target, with the click behaviour turned off — a
          click anywhere in a file list opening an OS file picker would be unusable. The
          Upload button above is the click path.
        */}
        <FileUploadDropzone
          className={cn(
            'block cursor-default rounded-md p-0 text-start',
            /*
              No resting border. The vendored dropzone draws a dashed one, which reads as an
              upload widget — correct for a drop pad, wrong for a file listing that happens to
              accept drops. The listing already sits in its own container, so a second dashed
              outline around it is noise. `border-transparent` rather than `border-0` keeps the
              box the same size, so nothing shifts when the drag state paints the border in.
            */
            'border-2 border-transparent border-solid',
            'data-dragging:border-primary data-dragging:bg-accent-subtle',
          )}
          disableClick
          role="group"
          aria-label="Folder contents"
        >
          {busy ? (
            <ListingSkeleton />
          ) : listing.isError ? (
            <ErrorState
              error={listing.error}
              onRetry={() => void listing.refetch()}
              title="Could not read the folder"
              variant="inline"
            />
          ) : entries.length === 0 && search ? (
            <EmptyState
              title="Nothing matches this search"
              description="Try another name or clear the search to see the whole folder."
              size="sm"
              action={{
                label: 'Clear search',
                onClick: () => {
                  changeSearch('');
                  searchBox.current?.focus();
                },
              }}
            />
          ) : entries.length === 0 && data?.unavailable ? (
            <EmptyState
              title="No readable items"
              description="Some entries could not be read. Check the folder permissions or retry the listing."
              size="sm"
              action={{ label: 'Try again', onClick: () => void listing.refetch() }}
            />
          ) : entries.length === 0 ? (
            <EmptyState
              description={
                canWrite
                  ? 'Drop files onto this panel to upload them, or make a folder to start organising. Everything here lives on the server’s data volume.'
                  : 'This folder is empty.'
              }
              icon={<Folder />}
              size="sm"
              title={path === '' ? 'The volume is empty' : 'Nothing in this folder'}
            />
          ) : (
            <Menu
              positioning={{ placement: 'bottom-end', getAnchorRect: () => point.current }}
              onOpenChange={({ open }) => {
                if (!open) point.current = null;
              }}
            >
              {wide ? (
                <Table aria-label="Files and folders" className="table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-12 ps-3">{selectAll}</TableHead>
                      <SortableHead
                        current={sort}
                        label="Name"
                        onSort={toggleSort}
                        sortKey="name"
                      />
                      <SortableHead
                        className="w-32"
                        current={sort}
                        label="Size"
                        onSort={toggleSort}
                        sortKey="size"
                      />
                      <SortableHead
                        className="w-44"
                        current={sort}
                        label="Modified"
                        onSort={toggleSort}
                        sortKey="modified"
                      />
                      <TableHead className="w-16 text-end">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>{rows}</TableBody>
                </Table>
              ) : (
                <>
                  <Button
                    className="h-auto min-h-11 max-w-full px-2 text-subhead whitespace-normal"
                    variant="ghost"
                    onClick={() => selectPage(!allSelected)}
                  >
                    {allSelected ? 'Clear the selection' : 'Select all items on this page'}
                  </Button>
                  <ul className="divide-y divide-separator">{rows}</ul>
                </>
              )}
              <RowActions
                entries={entries}
                canDelete={canDelete}
                canWrite={canWrite}
                compressing={compress.isPending}
                onCompress={(entry) => void createArchive(entry)}
                copyPath={copyPath.mutateAsync}
                downloadFile={downloadFile.mutateAsync}
                onExtract={reviewExtract}
                onRename={setRenaming}
                onDelete={setDeleting}
                onOpenFile={onOpenFile}
                runAction={runAction}
              />
            </Menu>
          )}
        </FileUploadDropzone>
        {!busy && pages > 1 && entries.length ? (
          <FilePager bottom page={page} pages={pages} onChange={changePage} />
        ) : null}
      </FileUpload>

      {/* Reserve the fixed phone nav and safe area. Let the actions scroll on short,
          enlarged screens so the selected files remain reachable above them. */}
      {selectedEntries.length > 0 ? (
        <div
          className="@container/selection sticky bottom-[calc(var(--pl-nav-clearance)+env(safe-area-inset-bottom,0px))] z-10 flex max-h-[38dvh] flex-wrap items-center gap-(--pl-space-xs) overflow-y-auto rounded-md border border-separator-strong bg-surface p-(--pl-space-xs) shadow-2 md:bottom-4 md:p-3"
          role="group"
          aria-label="Actions for the selected files"
        >
          <p className="me-auto text-subhead text-label wrap-anywhere @max-[24rem]/selection:basis-full">
            {formatCount(selectedEntries.length, 'item')} selected
          </p>
          <Button
            className={BULK_ACTION}
            disabled={!canWrite}
            ref={archiveButton}
            isLoading={compress.isPending}
            onClick={() => void createArchive()}
            variant="outline"
          >
            <Archive aria-hidden className="@max-[14rem]/selection:hidden" />
            Compress
          </Button>
          <Button
            className={BULK_ACTION}
            disabled={!canDelete}
            onClick={() => setDeleting(selectedEntries)}
            variant="outline"
            {...(canDelete ? {} : { 'aria-describedby': 'files-nodelete-hint' })}
          >
            Delete
          </Button>
          <Button
            className={BULK_ACTION}
            onClick={(event) => {
              setSelected(new Set());
              if (event.detail === 0) status.current?.focus();
            }}
            variant="ghost"
          >
            Clear
          </Button>
          {!canDelete ? (
            <p className="basis-full text-caption text-label-secondary" id="files-nodelete-hint">
              Deleting needs the files.delete permission.
            </p>
          ) : null}
        </div>
      ) : null}

      {/* ---- dialogs ---- */}
      <RenameDialog
        entry={visibleRename}
        isPending={rename.isPending}
        onClose={() => setRenaming(null)}
        onSubmit={(nextName) => {
          if (!visibleRename || rename.isPending) return;
          void runAction(
            'Couldn’t rename it',
            () => rename.mutateAsync({ from: visibleRename.path, to: joinPath(path, nextName) }),
            `Renamed to ${nextName}`,
          ).then((ok) => {
            if (ok) setRenaming(null);
          });
        }}
      />

      <CreateDialog
        existing={existing}
        isPending={createDirectory.isPending || writeFile.isPending}
        kind={canWrite ? creating : null}
        error={createError}
        onEdit={() => setCreateError('')}
        onClose={() => setCreating(null)}
        onSubmit={(name) => {
          if (!canWrite || !creating || createDirectory.isPending || writeFile.isPending) return;
          const target = joinPath(path, name);
          const request =
            creating === 'folder'
              ? createDirectory.mutateAsync(target)
              : writeFile.mutateAsync({ path: target, content: '', createOnly: true });
          void request.then(
            () => {
              toast.create({ title: `Created ${name}`, type: 'success' });
              setCreating(null);
            },
            (cause: unknown) => setCreateError(errorMessage(cause)),
          );
        }}
      />

      <FileReviewDialog
        action="Extract"
        finalFocusEl={() =>
          extractTrigger.current?.isConnected ? extractTrigger.current : status.current
        }
        name={visibleExtract?.name}
        pending={extract.isPending}
        disabled={Boolean(destinationProblem) || listing.isFetching}
        onClose={() => setExtracting(null)}
        onConfirm={() => {
          if (!visibleExtract || destinationProblem || extract.isPending || listing.isFetching)
            return;
          extract.mutate(
            {
              path: visibleExtract.path,
              destination: destination ? joinPath(path, destination) : path,
            },
            {
              onSuccess: () => {
                toast.create({
                  title: destination
                    ? `Extracted into ${destination}`
                    : `Extracted ${visibleExtract.name} here`,
                  type: 'success',
                });
                setExtracting(null);
              },
            },
          );
        }}
      >
        <Field invalid={Boolean(destinationProblem)}>
          <FieldLabel>Subfolder (optional)</FieldLabel>
          <Input
            className="h-11 font-mono"
            value={subfolder}
            disabled={extract.isPending}
            onChange={(event) => {
              setSubfolder(event.target.value);
              resetExtract();
            }}
          />
          <FieldHelper>
            Leave blank to extract here. An existing subfolder keeps its files.
          </FieldHelper>
          <FieldError>{destinationProblem}</FieldError>
        </Field>
        {extract.error ? (
          <p role="alert" className="text-subhead text-danger wrap-anywhere">
            {errorMessage(extract.error)}
            {extract.error instanceof ApiError && extract.error.status === 409
              ? ' Choose a new subfolder name and try again.'
              : null}
          </p>
        ) : null}
      </FileReviewDialog>

      <DeleteDialog
        entries={visibleDelete}
        isPending={deletePaths.isPending}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (!visibleDelete?.length || deletePaths.isPending) return;
          const targets = visibleDelete;
          void runAction(
            'Couldn’t delete that',
            () => deletePaths.mutateAsync(targets.map((entry) => entry.path)),
            `Deleted ${formatCount(targets.length, 'item')}`,
          ).then((ok) => {
            if (!ok) return;
            setDeleting(null);
            setSelected(new Set());
          });
        }}
      />
    </>
  );
});

// ---------------------------------------------------------------------------------------
// Breadcrumbs
// ---------------------------------------------------------------------------------------

/** More than this many folders deep and the middle collapses, so a long path cannot push
 *  the toolbar off screen on a phone. */
const BREADCRUMB_VISIBLE_TAIL = 2;

function PathBreadcrumbs({
  path,
  serverName,
  onNavigate,
}: {
  path: string;
  serverName: string;
  onNavigate: (path: string) => void;
}) {
  const segments = segmentsOf(path);
  const collapsed = segments.length > BREADCRUMB_VISIBLE_TAIL + 1;
  const hidden = collapsed ? segments.slice(0, segments.length - BREADCRUMB_VISIBLE_TAIL) : [];
  const shown = collapsed ? segments.slice(segments.length - BREADCRUMB_VISIBLE_TAIL) : segments;
  const hiddenOffset = hidden.length;

  return (
    <Breadcrumb aria-label="Folder path" className="min-w-0 overflow-x-auto">
      <BreadcrumbList className="flex-wrap">
        <BreadcrumbItem>
          <Button
            className="h-11 rounded-sm px-2 text-subhead text-label-secondary hover:text-label"
            onClick={() => onNavigate('')}
            variant="ghost"
          >
            <Folder aria-hidden />
            <span className="max-w-40 truncate">{serverName}</span>
          </Button>
        </BreadcrumbItem>

        {collapsed ? (
          <>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    aria-label={`Show the ${hidden.length} folders in between`}
                    className="hit-target h-11 rounded-sm px-2 text-label-secondary"
                    variant="ghost"
                  >
                    …
                  </Button>
                </MenuTrigger>
                <MenuContent>
                  {hidden.map((segment, index) => (
                    <MenuItem
                      key={segment + String(index)}
                      onClick={() => onNavigate(segments.slice(0, index + 1).join('/'))}
                      value={segment + String(index)}
                    >
                      <Folder aria-hidden />
                      {segment}
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
            </BreadcrumbItem>
          </>
        ) : null}

        {shown.map((segment, index) => {
          const absoluteIndex = hiddenOffset + index;
          const target = segments.slice(0, absoluteIndex + 1).join('/');
          const last = absoluteIndex === segments.length - 1;
          return (
            <Fragment key={target}>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                {last ? (
                  <BreadcrumbPage className="max-w-full truncate px-2 text-subhead" title={segment}>
                    {segment}
                  </BreadcrumbPage>
                ) : (
                  <Button
                    className="h-11 max-w-full rounded-sm px-2 text-subhead text-label-secondary hover:text-label"
                    onClick={() => onNavigate(target)}
                    variant="ghost"
                  >
                    <span className="truncate">{segment}</span>
                  </Button>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

// ---------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------

function SortableHead({
  label,
  sortKey,
  current,
  onSort,
  className,
}: {
  label: string;
  sortKey: SortKey;
  current: { key: SortKey; direction: SortDirection };
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = current.key === sortKey;
  const Arrow = current.direction === 'asc' ? ArrowUp : ArrowDown;

  return (
    <TableHead
      aria-sort={active ? (current.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className}
    >
      <Button
        className="h-11 rounded-sm px-2 text-subhead font-medium text-label-secondary hover:text-label"
        onClick={() => onSort(sortKey)}
        variant="ghost"
      >
        {label}
        {active ? <Arrow aria-hidden /> : null}
      </Button>
    </TableHead>
  );
}

// Keep the tri-state header on Ark. The binary rows use native checkboxes
// with the same Shark styling, avoiding 100 state machines per folder page.
function SelectFile({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="hit-target inline-flex size-4 shrink-0 cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        className="peer sr-only"
        aria-label={label}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        aria-hidden
        data-checked={checked ? '' : undefined}
        className={cn(
          checkboxVariants(),
          'pointer-events-none text-primary-foreground peer-checked:border-primary peer-checked:bg-primary peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/72 peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-background',
        )}
      >
        {checked ? <Check className="size-3.5" /> : null}
      </span>
    </label>
  );
}

interface RowProps {
  entry: FileEntry;
  selected: boolean;
  onToggle: (entry: FileEntry, checked: boolean) => void;
  onNavigate: (path: string) => void;
  onOpenFile: (entry: FileEntry) => void;
  point: RefObject<DOMRect | null>;
}

// Ark supports a single menu with many triggers. Paths, unlike row indexes, stay
// associated with the same file if a refresh reorders a page.
const triggerIcon = <MoreVertical aria-hidden className="size-4" />;
const triggerStyle = cn(
  buttonVariants({ variant: 'ghost', size: 'icon-lg' }),
  'size-11 text-label-secondary hover:text-label',
);

function ActionTrigger({
  entry,
  button,
}: {
  entry: FileEntry;
  button?: RefObject<HTMLButtonElement | null>;
}) {
  // Keep Ark's event handlers and a single menu. The overflow icon does not
  // depend on popup placement. Updating those attributes on every trigger
  // would write to all 100 rows when one menu opens or flips direction.
  const menu = useMenu();
  const value = encodeURIComponent(entry.path);
  const trigger = menu.getTriggerProps({ value });
  const active = menu.open && menu.triggerValue === value;
  return (
    <button
      {...trigger}
      data-slot="menu-trigger"
      data-side={undefined}
      data-placement={undefined}
      data-state={active ? 'open' : 'closed'}
      aria-controls={active ? trigger['aria-controls'] : undefined}
      ref={button}
      aria-label={`Actions for ${entry.name}`}
      className={triggerStyle}
    >
      {triggerIcon}
    </button>
  );
}

interface RowActionsProps {
  entries: FileEntry[];
  canWrite: boolean;
  canDelete: boolean;
  onOpenFile: (entry: FileEntry) => void;
  onRename: (entry: FileEntry) => void;
  onDelete: (entries: FileEntry[]) => void;
  runAction: (label: string, action: () => Promise<unknown>, success: string) => Promise<boolean>;
  downloadFile: ReturnType<typeof useDownloadFile>['mutateAsync'];
  compressing: boolean;
  onCompress: (entry: FileEntry) => void;
  onExtract: (entry: FileEntry, trigger: HTMLElement | null) => void;
  copyPath: ReturnType<typeof useCopyPath>['mutateAsync'];
}

function RowActions({
  entries,
  canWrite,
  canDelete,
  onOpenFile,
  onRename,
  onDelete,
  runAction,
  downloadFile,
  compressing,
  onCompress,
  onExtract,
  copyPath,
}: RowActionsProps) {
  const { triggerValue: value, getTriggerProps, open, setOpen } = useMenu();
  const triggerId = value ? getTriggerProps({ value }).id : null;
  const close = useEffectEvent(() => setOpen(false));
  useEffect(() => {
    if (!open || !triggerId) return;
    const origin = document.getElementById(triggerId);
    if (!origin) return;
    const anchor = origin.getBoundingClientRect();
    // Resizing the viewport or enlarging text can move the anchor offscreen
    // without scrolling, leaving the last menu actions out of reach.
    const visibility =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry], observer) => {
            if (!entry || entry.isIntersecting) return;
            observer.disconnect();
            if (document.activeElement?.matches(':focus-visible')) {
              origin.scrollIntoView({ block: 'nearest' });
            }
            close();
          })
        : null;
    // A right-click menu stays at its pointer coordinates. Dismiss it and
    // ordinary menus when their owning list moves, but let tall menus scroll.
    const dismiss = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(origin)) return;
      // Keyboard focus can queue a scroll just before Space opens this menu.
      // Only dismiss if the button actually moved since opening. Event timestamps
      // can be rounded or use a different clock from performance.now().
      const position = origin.getBoundingClientRect();
      if (position.top === anchor.top && position.left === anchor.left) return;
      visibility?.disconnect();
      close();
    };
    visibility?.observe(origin);
    document.addEventListener('scroll', dismiss, true);
    return () => {
      visibility?.disconnect();
      document.removeEventListener('scroll', dismiss, true);
    };
  }, [open, triggerId]);
  if (!value) return null;
  const entry = entries.find((item) => encodeURIComponent(item.path) === value);
  if (!entry) return null;
  const trigger = () => (triggerId ? document.getElementById(triggerId) : null);
  const copyName = async () => {
    const ok = await copyToClipboard(entry.name);
    toast.create(
      ok
        ? { title: 'Name copied', type: 'success' }
        : {
            title: 'Could not copy the name',
            description: entry.name,
            type: 'error',
          },
    );
    // The clipboard fallback removes its temporary textbox. Only restore
    // focus if the user hasn't already moved to another control.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) trigger()?.focus();
    });
  };
  const editable = isEditable(entry);
  const archive = entry.type === 'file' && ARCHIVE_PATTERN.test(entry.name);
  const isDirectory = entry.type === 'directory';

  return (
    <MenuContent className="w-64 max-w-[calc(100vw-2rem)] [&_[role=menuitem]]:min-h-11">
      {editable ? (
        <MenuItem onClick={() => onOpenFile(entry)} value="edit">
          <Notes aria-hidden />
          Edit
        </MenuItem>
      ) : null}

      <MenuItem
        disabled={isDirectory}
        onClick={() => {
          if (isDirectory) return;
          void runAction(
            'Couldn’t download it',
            () => downloadFile(entry.path),
            `Downloading ${entry.name}`,
          );
        }}
        value="download"
      >
        <Download aria-hidden />
        {isDirectory ? 'Download (compress it first)' : 'Download'}
      </MenuItem>

      <MenuItem
        disabled={!canWrite}
        onClick={() => {
          if (canWrite) onRename(entry);
        }}
        value="rename"
      >
        Rename
      </MenuItem>

      <MenuItem
        disabled={!canWrite}
        onClick={() =>
          canWrite &&
          void runAction(
            'Couldn’t duplicate it',
            () =>
              copyPath({
                from: entry.path,
                to: joinPath(parentOf(entry.path), duplicateName(entry.name)),
              }),
            `Copied to ${duplicateName(entry.name)}`,
          )
        }
        value="duplicate"
      >
        Duplicate
      </MenuItem>

      <MenuSeparator />

      <MenuItem
        disabled={!canWrite || compressing}
        onClick={() => onCompress(entry)}
        value="compress"
      >
        <Archive aria-hidden />
        Compress
      </MenuItem>

      <MenuItem
        disabled={!canWrite || !archive}
        onClick={() => {
          if (!canWrite || !archive) return;
          onExtract(entry, trigger());
        }}
        value="extract"
      >
        {archive ? 'Extract…' : 'Extract (ZIP or tar only)'}
      </MenuItem>

      <MenuSeparator />

      <MenuItem
        disabled={!canDelete}
        onClick={() => {
          if (canDelete) onDelete([entry]);
        }}
        value="delete"
        variant="destructive"
      >
        Delete
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        value="copy-name"
        className="flex-col items-start gap-1"
        onClick={() => void copyName()}
      >
        <span className="flex items-center gap-2">
          <Copy aria-hidden className="size-4" />
          Copy name
        </span>
        <span className="max-w-full select-text font-mono text-caption text-label-secondary wrap-anywhere whitespace-pre-wrap">
          {entry.name}
        </span>
      </MenuItem>
    </MenuContent>
  );
}

function OpenControl({
  entry,
  onNavigate,
  onOpenFile,
  className,
}: {
  entry: FileEntry;
  onNavigate: (path: string) => void;
  onOpenFile: (entry: FileEntry) => void;
  className?: string;
}) {
  const Icon = iconFor(entry);
  const openable = entry.type === 'directory' || isEditable(entry);

  const content = (
    <>
      <Icon
        aria-hidden
        className={cn(
          'size-4 shrink-0',
          entry.type === 'directory' ? 'text-label' : 'text-label-secondary',
        )}
      />
      <span className="truncate">{entry.name}</span>
    </>
  );

  if (!openable) {
    return (
      <span
        className={cn('flex min-w-0 items-center gap-2 py-2 text-subhead text-label', className)}
        title={entry.name}
      >
        {content}
        <span className="sr-only">
          {entry.type === 'symlink' ? ' — symbolic link' : ' — not a text file'}
        </span>
      </span>
    );
  }

  return (
    <Button
      className={cn(
        'h-11 min-w-0 max-w-full justify-start gap-2 rounded-sm px-2 text-subhead font-normal text-label',
        className,
      )}
      onClick={() => (entry.type === 'directory' ? onNavigate(entry.path) : onOpenFile(entry))}
      title={entry.name}
      variant="ghost"
    >
      {content}
    </Button>
  );
}

const FileRow = memo(function FileRow(props: RowProps) {
  const { entry, selected, onToggle, onNavigate, onOpenFile } = props;

  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <TableRow
      data-state={selected ? 'selected' : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        props.point.current = new DOMRect(event.clientX, event.clientY, 0, 0);
        trigger.current?.click();
      }}
    >
      <TableCell className="ps-3">
        <SelectFile
          label={`Select ${entry.name}`}
          checked={selected}
          onChange={(checked) => onToggle(entry, checked)}
        />
      </TableCell>
      <TableCell className="min-w-0">
        <OpenControl entry={entry} onNavigate={onNavigate} onOpenFile={onOpenFile} />
      </TableCell>
      <TableCell className="tabular font-mono text-caption text-label-secondary">
        {entry.type === 'directory' ? '—' : formatBytes(entry.sizeBytes)}
      </TableCell>
      <TableCell className="text-caption text-label-secondary">
        <time dateTime={entry.modifiedAt} title={new Date(entry.modifiedAt).toLocaleString()}>
          {formatRelativeTime(entry.modifiedAt)}
        </time>
      </TableCell>
      <TableCell className="text-end">
        <ActionTrigger entry={entry} button={trigger} />
      </TableCell>
    </TableRow>
  );
});

const FileCard = memo(function FileCard(props: RowProps) {
  const { entry, selected, onToggle, onNavigate, onOpenFile } = props;

  return (
    <li className="flex items-center gap-2 px-2 py-1">
      <SelectFile
        label={`Select ${entry.name}`}
        checked={selected}
        onChange={(checked) => onToggle(entry, checked)}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <OpenControl
          className="w-full"
          entry={entry}
          onNavigate={onNavigate}
          onOpenFile={onOpenFile}
        />
        <p className="tabular ps-2 font-mono text-caption text-label-secondary">
          {entry.type === 'directory' ? 'Folder' : formatBytes(entry.sizeBytes)}
          {' · '}
          <time dateTime={entry.modifiedAt} title={new Date(entry.modifiedAt).toLocaleString()}>
            {formatRelativeTime(entry.modifiedAt)}
          </time>
        </p>
      </div>
      <ActionTrigger entry={entry} />
    </li>
  );
});

function ListingSkeleton() {
  return (
    <div className="flex flex-col gap-2 p-3">
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <Skeleton className="h-11 rounded-sm" key={index} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------------------

/** Characters the API's path schema rejects, checked here so the dialog can say so first. */
function nameProblem(name: string, existing: readonly string[] = []): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'Give it a name.';
  if (trimmed === '.' || trimmed === '..') return 'That name is reserved by the filesystem.';
  if (trimmed.includes('/') || trimmed.includes('\\'))
    return 'A name cannot contain a slash. Use New folder to nest it.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return 'A name cannot contain control characters.';
  if (existing.includes(trimmed)) return 'Something here already has that name.';
  return null;
}

function RenameDialog({
  entry,
  isPending,
  onClose,
  onSubmit,
}: {
  entry: FileEntry | null;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState('');
  useEffect(() => setName(entry?.name ?? ''), [entry]);

  const problem = entry ? nameProblem(name) : null;

  return (
    <Dialog onOpenChange={({ open }) => (open ? undefined : onClose())} open={entry !== null}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle className="font-sans text-title-3 font-semibold">
            Rename {entry?.name}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <form
            id="rename-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!problem) onSubmit(name.trim());
            }}
          >
            <Field invalid={Boolean(problem)}>
              <FieldLabel>New name</FieldLabel>
              <Input
                autoFocus
                className="h-11 font-mono"
                onChange={(event) => setName(event.target.value)}
                value={name}
              />
              <FieldHelper>It stays in the same folder.</FieldHelper>
              <FieldError>{problem}</FieldError>
            </Field>
          </form>
        </DialogBody>
        <DialogFooter>
          <Button className={ACTION} onClick={onClose} variant="outline">
            Cancel
          </Button>
          <Button
            className={ACTION}
            disabled={Boolean(problem)}
            form="rename-form"
            isLoading={isPending}
            type="submit"
          >
            Rename
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateDialog({
  kind,
  existing,
  error,
  onEdit,
  isPending,
  onClose,
  onSubmit,
}: {
  kind: 'file' | 'folder' | null;
  existing: readonly string[];
  error: string;
  onEdit: () => void;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState('');
  useEffect(() => setName(''), [kind]);

  const problem = kind ? nameProblem(name, existing) : null;
  const isFolder = kind === 'folder';

  return (
    <Dialog onOpenChange={({ open }) => (open ? undefined : onClose())} open={kind !== null}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle className="font-sans text-title-3 font-semibold">
            {isFolder ? 'New folder' : 'New file'}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <form
            id="create-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!problem) onSubmit(name.trim());
            }}
          >
            <Field invalid={Boolean(problem || error)}>
              <FieldLabel>Name</FieldLabel>
              <Input
                autoFocus
                className="h-11 font-mono"
                onChange={(event) => {
                  onEdit();
                  setName(event.target.value);
                }}
                placeholder={isFolder ? 'plugins' : 'server.properties'}
                value={name}
              />
              <FieldHelper>
                {isFolder
                  ? 'Created in the current folder.'
                  : 'Created empty in the current folder.'}
              </FieldHelper>
              <FieldError>{problem || error}</FieldError>
            </Field>
          </form>
        </DialogBody>
        <DialogFooter>
          <Button className={ACTION} onClick={onClose} variant="outline">
            Cancel
          </Button>
          <Button
            className={ACTION}
            disabled={Boolean(problem)}
            form="create-form"
            isLoading={isPending}
            type="submit"
          >
            {isFolder ? 'Create folder' : 'Create file'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  entries,
  isPending,
  onClose,
  onConfirm,
}: {
  entries: FileEntry[] | null;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const rows = entries ?? [];
  const single = rows.length === 1 ? rows[0] : undefined;
  const folders = rows.filter((entry) => entry.type === 'directory').length;
  const bytes = rows.reduce((total, entry) => total + entry.sizeBytes, 0);

  return (
    <AlertDialog onOpenChange={({ open }) => (open ? undefined : onClose())} open={rows.length > 0}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="font-sans text-title-3 font-semibold">
            {single ? `Delete ${single.name}?` : `Delete ${formatCount(rows.length, 'item')}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {single?.type === 'directory'
              ? `Everything inside ${single.name} goes with it.`
              : folders > 0
                ? `${formatCount(folders, 'folder')} and everything inside them go too.`
                : 'This removes the files from the server’s volume.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogBody className="flex flex-col gap-3 text-subhead text-label-secondary">
          <p>
            This cannot be undone. There is no trash — recovery requires a backup taken before now.
          </p>
          {rows.length > 1 ? (
            <ul className="max-h-40 overflow-y-auto rounded-sm bg-bg-sunken p-2 font-mono text-caption text-label-secondary">
              {rows.map((entry) => (
                <li className="truncate" key={entry.path} title={entry.path}>
                  {entry.path}
                </li>
              ))}
            </ul>
          ) : null}
          {bytes > 0 ? (
            <p className="tabular font-mono text-caption text-label-secondary">
              {formatBytes(bytes)} freed.
            </p>
          ) : null}
        </AlertDialogBody>
        <AlertDialogFooter>
          <AlertDialogCancel className={ACTION}>Keep it</AlertDialogCancel>
          <AlertDialogAction
            className={ACTION}
            isLoading={isPending}
            onClick={onConfirm}
            variant="destructive"
          >
            {single ? `Delete ${single.type === 'directory' ? 'folder' : 'file'}` : 'Delete them'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// Constant-size controls even when a region folder spans thousands of pages.
function FilePager({
  page,
  pages,
  onChange,
  bottom = false,
}: {
  page: number;
  pages: number;
  onChange: (page: number) => void;
  bottom?: boolean;
}) {
  return (
    <nav
      aria-label={bottom ? 'File pages below results' : 'File pages above results'}
      className="flex min-w-0 flex-wrap items-center gap-1"
    >
      <Button
        variant="ghost"
        size="icon-lg"
        className="size-11"
        disabled={page <= 1}
        aria-label="Previous page"
        onClick={() => onChange(page - 1)}
      >
        <ChevronLeft aria-hidden />
      </Button>
      <form
        className="flex min-w-0 flex-wrap items-center gap-2 text-subhead text-label-secondary"
        onSubmit={(event) => {
          event.preventDefault();
          const value = Number(new FormData(event.currentTarget).get('page'));
          if (Number.isInteger(value) && value >= 1 && value <= pages) onChange(value);
        }}
      >
        <label className="inline-flex items-center gap-2">
          Page
          <Input
            key={page}
            type="number"
            name="page"
            inputMode="numeric"
            required
            min={1}
            max={pages}
            defaultValue={page}
            className="h-11 w-20 tabular focus-visible:ring-ring/72"
          />
        </label>
        <span className="tabular">of {pages.toLocaleString()}</span>
        <Button type="submit" variant="ghost" className="h-11 min-w-11 px-2 text-subhead">
          Go
        </Button>
      </form>
      <Button
        variant="ghost"
        size="icon-lg"
        className="size-11"
        disabled={page >= pages}
        aria-label="Next page"
        onClick={() => onChange(page + 1)}
      >
        <ChevronRight aria-hidden />
      </Button>
    </nav>
  );
}

function FileReviewDialog({
  action,
  name,
  pending = false,
  disabled = false,
  children,
  finalFocusEl,
  onClose,
  onConfirm,
}: {
  action: 'Replace file' | 'Extract';
  name?: string | undefined;
  pending?: boolean;
  disabled?: boolean;
  children?: ReactNode;
  finalFocusEl: () => HTMLElement | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const replace = action === 'Replace file';
  return (
    <AlertDialog
      open={name !== undefined}
      initialFocusEl={() => cancel.current}
      finalFocusEl={finalFocusEl}
      onOpenChange={({ open }) => {
        if (!open && !pending) onClose();
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="font-sans text-title-3 font-semibold wrap-anywhere">
            {replace ? 'Replace the existing file?' : 'Extract this archive?'}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogBody
          className="flex flex-col gap-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          tabIndex={0}
          role="region"
          aria-label={replace ? 'Replacement details' : 'Extraction details'}
        >
          <AlertDialogDescription className="wrap-anywhere text-label-secondary">
            {replace
              ? `Uploading ${name} again will replace the file with that name in this folder. Back up anything you need to keep.`
              : `Extracting ${name} stops if a file would be overwritten.`}
            {!replace &&
              name &&
              /\.mc(?:world|pack|addon|template)$/i.test(name) &&
              ' Choose a new folder. Review the extracted files before selecting a world or enabling a Bedrock pack.'}
          </AlertDialogDescription>
          {children}
        </AlertDialogBody>
        <AlertDialogFooter className="flex-wrap">
          <AlertDialogCancel autoFocus ref={cancel} className={ACTION} disabled={pending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            className={ACTION}
            disabled={pending || disabled}
            isLoading={pending}
            onClick={onConfirm}
            variant={replace ? 'destructive' : 'default'}
          >
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
