import { createHash } from 'node:crypto';
import { lstat, realpath as fsRealpath } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { readNativeFile, writeNativeFile, type Upload } from '../lib/file-stream.js';
import {
  type FileArchive,
  type FileChange,
  changeEntry,
  removeEntries,
  invalidateDiskUsage,
  listDirectory,
  runFileArchive,
  withArchiveSlot,
} from '../lib/storage.js';
import {
  LIMITS,
  PlatterError,
  serverPathSchema,
  readFileResponseSchema,
  type FileEntry,
  type ListFilesQuery,
  type ListFilesResponse,
} from '@platter/shared';
import { serverDataDir } from '../lib/paths.js';
import { assertFilesIdle, withDataEdit, withSnapshotGuard } from '../lib/restore-guard.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { withServerLock } from './lifecycle.js';
import { badRequest, conflict, internal, notFound } from '../lib/errors.js';

// Keep the configured path for the descriptor walk. Resolving a linked
// parent here would turn its target into a trusted server directory.
async function serverRoot(serverId: string): Promise<string> {
  const root = serverDataDir(serverId);
  try {
    if (!(await lstat(path.dirname(root))).isDirectory() || !(await lstat(root)).isDirectory())
      throw badRequest('The server data directory is invalid.');
    return root;
  } catch (error) {
    throw pathError(error);
  }
}

function pathError(error: unknown) {
  if (error instanceof PlatterError) return error;
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT':
      return notFound('file or folder');
    case 'ENOTDIR':
    case 'ELOOP':
      return badRequest('Choose a path inside the server folder.');
    default:
      return internal('Could not resolve the server file.', error);
  }
}

function normalizedPath(value: string): string {
  const result = serverPathSchema.safeParse(value);
  if (!result.success || result.data.startsWith('/'))
    throw badRequest('Choose a path inside the server folder.');
  const normalized = path.posix.normalize(result.data).replace(/\/$/, '');
  return normalized === '.' ? '' : normalized;
}

// Retain the API's support for reading aliases pointing inside a server.
// The worker opens the resolved relative path again without following links.
// Every mutation instead uses the original, normalized name.
async function resolveServerPath(serverId: string, relPath: string) {
  const root = await serverRoot(serverId);
  try {
    // Compare canonical paths only to resolve in-tree read aliases, including
    // the standard /private aliases on macOS. Never send that base to Rust.
    const canonical = await fsRealpath(root);
    const absolute = await fsRealpath(path.join(canonical, normalizedPath(relPath)));
    if (absolute !== canonical && !absolute.startsWith(canonical + path.sep))
      throw badRequest('That path is outside the server directory.');
    return {
      root,
      absolute,
      relative: path.relative(canonical, absolute).split(path.sep).join('/'),
    };
  } catch (error) {
    throw pathError(error);
  }
}

const TEXT_EXTENSIONS: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.yml': 'application/yaml',
  '.yaml': 'application/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.properties': 'text/plain',
  '.cfg': 'text/plain',
  '.conf': 'text/plain',
  '.env': 'text/plain',
  '.xml': 'application/xml',
  '.csv': 'text/csv',
  '.sh': 'text/x-shellscript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.html': 'text/html',
  '.css': 'text/css',
  '.sql': 'application/sql',
  '.py': 'text/x-python',
};

const BINARY_EXTENSIONS: Record<string, string> = {
  '.jar': 'application/java-archive',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.zst': 'application/zstd',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.db': 'application/x-sqlite3',
  '.class': 'application/java-vm',
  // Minecraft region/schematic/NBT formats. Editing these byte-for-byte is not a text
  // editor's job — they are surfaced as downloadable, not editable.
  '.mca': 'application/octet-stream',
  '.mcr': 'application/octet-stream',
  '.dat': 'application/octet-stream',
  '.nbt': 'application/octet-stream',
  '.schem': 'application/octet-stream',
};

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index < 0 ? '' : name.slice(index).toLowerCase();
}

function mimeTypeOf(name: string, type: FileEntry['type']): string | null {
  if (type !== 'file') return null;
  const ext = extensionOf(name);
  return TEXT_EXTENSIONS[ext] ?? BINARY_EXTENSIONS[ext] ?? null;
}

function editedEntry(
  relative: string,
  result: Omit<Awaited<ReturnType<typeof changeEntry>>, 'type'> & { type?: FileEntry['type'] },
): FileEntry {
  const type = result.type ?? 'file';
  const name = path.posix.basename(relative);
  return {
    name,
    path: relative,
    type,
    sizeBytes: result.sizeBytes,
    mode: result.mode,
    modifiedAt: new Date(result.modifiedMs).toISOString(),
    mimeType: mimeTypeOf(name, type),
    editable:
      type === 'file' &&
      result.text &&
      result.sizeBytes <= editLimit(relative) &&
      !Object.hasOwn(BINARY_EXTENSIONS, extensionOf(name)),
  };
}

function posixJoin(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

function parentOf(relative: string): string | null {
  if (relative === '') return null;
  const index = relative.lastIndexOf('/');
  return index < 0 ? '' : relative.slice(0, index);
}

// Legacy clients request the whole directory. Refuse an oversized result
// explicitly so they never mistake the first page for a complete listing.
const UNPAGED_LIMIT = 4096;

export async function listServerFiles(
  serverId: string,
  relPath: string,
  options: Omit<ListFilesQuery, 'path'> = {},
  signal?: AbortSignal,
): Promise<ListFilesResponse> {
  signal?.throwIfAborted();
  const resolved = await resolveServerPath(serverId, relPath);
  if (!(await lstat(resolved.absolute)).isDirectory())
    throw badRequest('That path is not a folder.');

  const paged = Object.values(options).some((value) => value !== undefined);
  const offset = options.offset ?? 0;
  const limit = options.limit ?? (paged ? 100 : UNPAGED_LIMIT);
  const page = await listDirectory(
    {
      root: resolved.root,
      directory: resolved.relative,
      sort: options.sort ?? 'name',
      direction: options.direction ?? 'asc',
      search: options.search ?? '',
      offset,
      limit,
      maxEditBytes: LIMITS.maxFileEditBytes,
      binaryExtensions: Object.keys(BINARY_EXTENSIONS),
    },
    signal,
  );
  if (!paged && page.total > limit) {
    throw badRequest(
      'This folder has more than 4,096 entries. Use limit and offset to request a page.',
    );
  }
  return {
    path: resolved.relative,
    parent: parentOf(resolved.relative),
    total: page.total,
    unavailable: page.unavailable,
    offset,
    limit,
    entries: page.entries.map(({ modifiedMs, ...entry }) => {
      const relative = posixJoin(resolved.relative, entry.name);
      return {
        ...entry,
        path: relative,
        editable: entry.editable && entry.sizeBytes <= editLimit(relative),
        modifiedAt: new Date(modifiedMs).toISOString(),
        mimeType: mimeTypeOf(entry.name, entry.type),
      };
    }),
  };
}

/** Read is capped independently of the write cap: a log a human wants to *view* is
 * routinely bigger than one Platter will let them save back through the editor. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

// These two files have dedicated parsers with smaller limits. A conditional
// editor save must fit the same bound as the revision the worker checks.
function editLimit(relative: string) {
  if (relative === 'server.properties') return 256 * 1024;
  if (relative === '.platter/mods.json') return 2 * 1024 * 1024;
  return LIMITS.maxFileEditBytes;
}

function revision(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

// The native encoder contributes exactly one quoted JSON string. Validate
// the remaining fields with the same response schema used by Fastify.
const fileMetadataSchema = readFileResponseSchema.omit({ content: true });

export async function readServerFile(
  serverId: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<Readable> {
  const resolved = await resolveServerPath(serverId, relPath);

  const { sizeBytes, bytes, sha256, stream } = await readNativeFile(
    resolved.root,
    resolved.relative,
    MAX_READ_BYTES,
    signal,
    'editor',
  );
  const truncated = sizeBytes > bytes;

  const name = path.basename(resolved.absolute);
  const metadata = fileMetadataSchema.parse({
    path: resolved.relative,
    sizeBytes,
    truncated,
    sha256,
    editable:
      !!sha256 &&
      sizeBytes <= editLimit(resolved.relative) &&
      !Object.hasOwn(BINARY_EXTENSIONS, extensionOf(name)),
    mimeType: mimeTypeOf(name, 'file'),
  });
  async function* response() {
    yield Buffer.from(JSON.stringify(metadata).slice(0, -1) + ',"content":');
    // EOF also checks the worker exit status. Never finish the JSON
    // object on an interrupted transfer, even if the last quote arrived.
    yield* stream;
    yield Buffer.from('}');
  }
  const body = Readable.from(response(), { objectMode: false });
  body.once('close', () => stream.destroy());
  return body;
}

export interface DownloadableFile {
  stream: Readable;
  name: string;
  sizeBytes: number;
  mimeType: string | null;
}

export async function getServerFileForDownload(
  serverId: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<DownloadableFile> {
  const resolved = await resolveServerPath(serverId, relPath);
  const { sizeBytes, stream } = await readNativeFile(
    resolved.root,
    resolved.relative,
    null,
    signal,
  );
  const name = path.basename(resolved.absolute);
  return {
    stream,
    name,
    sizeBytes,
    mimeType: mimeTypeOf(name, 'file'),
  };
}

// ---------------------------------------------------------------------------
// Writing — atomic so a crash mid-save never truncates a config file
// ---------------------------------------------------------------------------

/** Claim before resolving even the first path, which may point into a different tree after a restore. */
function fileEdit<Args extends unknown[], Result>(
  edit: (serverId: string, ...args: Args) => Promise<Result>,
): (serverId: string, ...args: Args) => Promise<Result> {
  return (serverId, ...args) => withDataEdit(serverId, () => edit(serverId, ...args));
}

async function saveFile(
  serverId: string,
  relPath: string,
  content: string | Upload,
  createOnly: boolean,
  signal?: AbortSignal,
  ifSha256?: string,
): Promise<FileEntry> {
  // Preserve the lexical leaf. Resolving a link first would silently edit or
  // overwrite its target. Rust opens every component relative to a pinned root.
  const relative = normalizedPath(relPath);
  if (!relative) throw badRequest('The server root cannot be written to as a file.');
  const root = await serverRoot(serverId);
  const result = await writeNativeFile(
    { root, path: relative, createOnly, ifSha256 },
    content,
    signal,
  );
  invalidateDiskUsage(serverDataDir(serverId));
  if (result.warning) getLogHub(serverId).system(result.warning);
  const entry = editedEntry(relative, result);
  if (typeof content === 'string') entry.sha256 = revision(content);
  return entry;
}

export const writeServerFile = fileEdit(
  (
    serverId: string,
    relPath: string,
    content: string,
    createOnly: boolean = false,
    signal?: AbortSignal,
    ifSha256?: string,
  ) => {
    if (ifSha256 !== undefined && (createOnly || !/^[a-f0-9]{64}$/.test(ifSha256))) {
      throw badRequest('Use a valid SHA-256 revision only when updating an existing file.');
    }
    const limit =
      ifSha256 === undefined ? LIMITS.maxFileEditBytes : editLimit(normalizedPath(relPath));
    if (Buffer.byteLength(content, 'utf8') > limit) {
      throw new PlatterError(
        'payload_too_large',
        'Text edits are limited to ' +
          limit.toLocaleString('en-US') +
          ' UTF-8 bytes. Trim the file or upload a replacement.',
      );
    }
    if (content.includes('\0') || /[\ud800-\udfff]/u.test(content)) {
      throw badRequest(
        'Text edits require valid UTF-8 without NUL bytes. Use an upload for binary files.',
      );
    }
    return saveFile(serverId, relPath, content, createOnly, signal, ifSha256);
  },
);

export async function writeServerFileStream(
  serverId: string,
  relPath: string,
  stream: Upload,
  createOnly = false,
  signal?: AbortSignal,
): Promise<FileEntry> {
  // The part can fail while the directory or a worker slot is pending.
  // Node remembers the error in readable.errored for the publisher. Keep
  // a listener while draining a refused part, too.
  stream.once('error', () => {});
  return withDataEdit(serverId, () =>
    saveFile(serverId, relPath, stream, createOnly, signal),
  ).catch((error: unknown) => {
    // Multipart must consume the part even when the guard refused it before piping.
    if (!stream.destroyed) stream.resume();
    throw error;
  });
}

// ---------------------------------------------------------------------------
// Directories, rename, copy, delete
// ---------------------------------------------------------------------------

async function applyChange(serverId: string, root: string, change: FileChange) {
  const result = await changeEntry({ ...change, root }).finally(() =>
    invalidateDiskUsage(serverDataDir(serverId)),
  );
  if (result.warning) getLogHub(serverId).system(result.warning);
  return editedEntry(change.op === 'mkdir' ? change.path : change.to, result);
}

export const createServerDirectory = fileEdit(async (serverId: string, relPath: string) =>
  applyChange(serverId, await serverRoot(serverId), { op: 'mkdir', path: normalizedPath(relPath) }),
);

export const renameServerPath = fileEdit(async (serverId: string, from: string, to: string) =>
  applyChange(serverId, await serverRoot(serverId), {
    op: 'rename',
    from: normalizedPath(from),
    to: normalizedPath(to),
  }),
);

// Use one lock order for backups, archives and recursive edits. A cancelled
// request can leave the queue, but never release a running publisher's lock.
async function treeChange<T>(
  serverId: string,
  signal: AbortSignal | undefined,
  publish: (root: string) => Promise<T>,
): Promise<T> {
  assertFilesIdle(serverId);
  return withArchiveSlot(
    () =>
      withServerLock(serverId, () =>
        withSnapshotGuard(serverId, async () => {
          signal?.throwIfAborted();
          const root = await serverRoot(serverId);
          signal?.throwIfAborted();
          return publish(root);
        }),
      ),
    signal,
  );
}

export async function copyServerPath(
  serverId: string,
  from: string,
  to: string,
  { maxTotalBytes = LIMITS.maxUploadBytes, signal }: ArchiveOptions = {},
): Promise<FileEntry> {
  return treeChange(serverId, signal, (root) =>
    applyChange(serverId, root, {
      op: 'copy',
      from: normalizedPath(from),
      to: normalizedPath(to),
      maxBytes: maxTotalBytes,
    }),
  );
}

export async function deleteServerPaths(
  serverId: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
): Promise<{ deleted: string[] }> {
  return treeChange(serverId, signal, async (root) => {
    const paths = relPaths.map(normalizedPath);
    if (paths.includes('')) throw badRequest('The server root cannot be deleted.');
    const result = await removeEntries(root, paths).finally(() =>
      invalidateDiskUsage(serverDataDir(serverId)),
    );
    if (result.warning) getLogHub(serverId).system(result.warning);
    return { deleted: result.deleted };
  });
}

// ---------------------------------------------------------------------------
// Compress / extract
// ---------------------------------------------------------------------------

function defaultArchiveName(firstRelative: string): string {
  const dir = parentOf(firstRelative) ?? '';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return posixJoin(dir, `archive-${stamp}.tar.gz`);
}

export interface ArchiveOptions {
  /** Server disk allowance in bytes, applied to the uncompressed data. */
  maxTotalBytes?: number;
  /** Cancel queued requests only. Once publishing, the worker must finish. */
  signal?: AbortSignal;
}

async function fileArchive(
  serverId: string,
  job: FileArchive,
  { maxTotalBytes = LIMITS.maxUploadBytes, signal }: ArchiveOptions,
): Promise<FileEntry> {
  return treeChange(serverId, signal, async (root) => {
    // Usage is keyed by the configured directory, which can differ from
    // its canonical pathname (for example, /tmp on macOS).
    const result = await runFileArchive({ ...job, root, maxBytes: maxTotalBytes }).finally(() =>
      invalidateDiskUsage(serverDataDir(serverId)),
    );
    if (result.warning) getLogHub(serverId).system(result.warning);

    const output = await resolveServerPath(serverId, job.destination);
    const changed = () =>
      conflict('The destination changed. Refresh the folder to check the result.');
    if (output.relative !== job.destination || output.root !== root) throw changed();
    const stat = await lstat(output.absolute);
    if (job.op === 'compress' ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())
      throw changed();
    const type = job.op === 'compress' ? 'file' : 'directory';
    const name = path.basename(output.absolute);
    return {
      name,
      path: output.relative,
      type,
      sizeBytes: stat.size,
      mode: (stat.mode & 0o7777).toString(8).padStart(4, '0'),
      modifiedAt: stat.mtime.toISOString(),
      mimeType: mimeTypeOf(name, type),
      editable: false,
    };
  });
}

export async function compressServerPaths(
  serverId: string,
  relPaths: readonly string[],
  destination?: string,
  options: ArchiveOptions = {},
): Promise<FileEntry> {
  const paths = relPaths.map(normalizedPath);
  return fileArchive(
    serverId,
    {
      op: 'compress',
      paths,
      destination: normalizedPath(destination ?? defaultArchiveName(paths[0] ?? '')),
    },
    options,
  );
}

export async function extractServerArchive(
  serverId: string,
  relPath: string,
  destinationRelPath: string,
  options: ArchiveOptions = {},
): Promise<FileEntry> {
  return fileArchive(
    serverId,
    {
      op: 'extract',
      archive: normalizedPath(relPath),
      destination: normalizedPath(destinationRelPath),
    },
    options,
  );
}
