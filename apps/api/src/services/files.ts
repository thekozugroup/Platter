import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  cp,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  realpath as fsRealpath,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { z } from 'zod';
import {
  type FileArchive,
  invalidateDiskUsage,
  listDirectory,
  runFileArchive,
  withArchiveSlot,
} from '../lib/storage.js';
import {
  LIMITS,
  PlatterError,
  serverPathSchema,
  type readFileResponseSchema,
  type FileEntry,
  type ListFilesQuery,
  type ListFilesResponse,
} from '@platter/shared';
import { serverDataDir } from '../lib/paths.js';
import { assertFilesIdle, withDataEdit, withSnapshotGuard } from '../lib/restore-guard.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { withServerLock } from './lifecycle.js';
import { alreadyExists, badRequest, conflict, internal, notFound } from '../lib/errors.js';

// Not exported by `packages/shared` alongside its schema (unlike `ListFilesResponse`) — the
// response shape is still the schema's, just inferred locally rather than left `unknown`.
type ReadFileResponse = z.infer<typeof readFileResponseSchema>;

/**
 * The server's file manager.
 *
 * Every path here starts as a client-supplied string. `serverPathSchema` (packages/shared)
 * already rejects a literal `..` segment and embedded NUL bytes, but that is a lexical
 * check on the string a client typed — it says nothing about what is actually on disk. A
 * symlink planted inside the volume (an uploaded mod, a careless plugin, or the game itself
 * writing one) can point anywhere, and every fs call below would happily follow it out of
 * the sandbox. Ordinary operations check containment again through `resolveServerPath`.
 * Archives keep the original path components so the native worker can reject any link
 * while opening each directory relative to a verified parent descriptor.
 */

// ---------------------------------------------------------------------------
// Safe path resolution
// ---------------------------------------------------------------------------

interface ResolvedServerPath {
  root: string;
  /** Absolute, symlink-resolved path. Every fs call below uses this, never the raw input. */
  absolute: string;
  /** Normalised, `/`-separated path relative to the server root. `''` is the root itself. */
  relative: string;
  /** Whether `absolute` exists right now. A concurrent writer can still invalidate this. */
  exists: boolean;
  /** Path segments beyond the deepest existing ancestor. Empty when `exists` is true. */
  missing: string[];
  isRoot: boolean;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Walks up from `target` until it finds something that exists, then canonicalises that
 * ancestor. The segments below it are returned untouched: they do not exist, so there is
 * nothing for them to dereference, and treating them literally is what lets `mkdir` and
 * `writeFile` target a path that is not there yet.
 */
async function realpathDeepestExisting(
  target: string,
): Promise<{ real: string; missing: string[] }> {
  let current = target;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await fsRealpath(current);
      return { real, missing };
    } catch (error) {
      if (!isEnoent(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) {
        // Reached the filesystem root without resolving anything real. Only possible if
        // the server root itself is unreadable, which `resolveServerPath` checks first.
        throw internal('Could not resolve a path against the server data directory.');
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function serverRoot(serverId: string): Promise<string> {
  const root = serverDataDir(serverId);
  try {
    if (!(await lstat(root)).isDirectory())
      throw badRequest('The server data directory is invalid.');
    return await fsRealpath(root);
  } catch (error) {
    if (isEnoent(error)) throw notFound('server data directory');
    throw translateFsError(error, 'Could not resolve the server data directory.');
  }
}

async function resolveServerPath(serverId: string, relPath: string): Promise<ResolvedServerPath> {
  const realRoot = await serverRoot(serverId);

  // `serverPathSchema` does not forbid a leading slash, and `path.resolve(root, '/etc/passwd')`
  // would discard `root` entirely and hand back `/etc/passwd` verbatim — rejected outright
  // rather than reinterpreted as "relative to the root", so an absolute-looking path gets
  // a clear refusal instead of a confusing 404 for a file that only looks like it exists.
  if (relPath.startsWith('/')) {
    throw badRequest('That path is outside the server directory.');
  }
  const lexical = path.resolve(path.join(realRoot, relPath));

  const { real, missing } = await realpathDeepestExisting(lexical);
  const candidate = missing.length === 0 ? real : path.join(real, ...missing);

  // The check that actually matters: a symlink anywhere on the path — including the final
  // component itself — that resolves outside the server directory is treated exactly like
  // `../../etc/passwd` typed by hand, because on disk that is precisely what it is.
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw badRequest('That path is outside the server directory.');
  }

  return {
    root: realRoot,
    absolute: candidate,
    relative: path.relative(realRoot, candidate).split(path.sep).join('/'),
    exists: missing.length === 0,
    missing,
    isRoot: candidate === realRoot,
  };
}

/**
 * The final component *without* dereferencing it, when that component is a symlink.
 *
 * `resolveServerPath` deliberately canonicalises everything, which is right for reading and
 * writing — the bytes really do live at the target. It is wrong for deleting and renaming: a
 * link is its own object, and `rm` on the realpath destroys whatever it points at. A user
 * who deletes what the file list showed as a shortcut would lose the world folder behind it.
 *
 * The parent chain is still resolved and containment-checked, so this narrows what is
 * dereferenced to exactly one component and gives up no part of the sandbox. Returns null
 * when the entry is not a link, and the caller falls back to the ordinary resolved path.
 */
async function resolveLinkItself(
  serverId: string,
  relPath: string,
): Promise<{ absolute: string; relative: string } | null> {
  if (relPath.startsWith('/')) return null;
  const realRoot = await serverRoot(serverId);
  try {
    const lexical = path.resolve(path.join(realRoot, relPath));
    if (lexical === realRoot) return null;

    const realParent = await fsRealpath(path.dirname(lexical));
    if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) return null;

    const absolute = path.join(realParent, path.basename(lexical));
    const st = await lstat(absolute);
    if (!st.isSymbolicLink()) return null;
    return { absolute, relative: path.relative(realRoot, absolute).split(path.sep).join('/') };
  } catch {
    // Nothing there, or a parent that does not resolve. Both are the ordinary path's problem.
    return null;
  }
}

/** Maps common fs failures onto the error the client actually needs to hear. */
function translateFsError(error: unknown, fallback: string): PlatterError {
  if (error instanceof PlatterError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return notFound('file or folder');
  if (code === 'ENOTDIR') return badRequest('A parent of that path is a file, not a folder.');
  if (code === 'EEXIST') return alreadyExists('file or folder');
  if (code === 'ENOTEMPTY') return conflict('That folder is not empty.');
  if (code === 'EISDIR') return badRequest('That path is a folder, not a file.');
  if (code === 'ENOSPC')
    return new PlatterError('internal_error', 'The node is out of disk space.');
  return internal(fallback, error);
}

// ---------------------------------------------------------------------------
// Entry metadata: mime sniffing, binary detection, the editable decision
// ---------------------------------------------------------------------------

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

const MAX_SNIFF_BYTES = 512;

/** Recheck the opened file before using it. A game may rotate logs or
 * replace an entry between resolving its name and opening it. */
async function openRegular(absolutePath: string) {
  const handle = await open(
    absolutePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    throw translateFsError(error, 'Could not open that file.');
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1)
      throw badRequest('Choose a regular file without hard links.');
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function sniffIsBinary(absolutePath: string): Promise<boolean> {
  const { handle } = await openRegular(absolutePath);
  try {
    const buffer = Buffer.alloc(MAX_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_SNIFF_BYTES, 0);
    if (bytesRead === 0) return false;
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) return true; // a NUL byte is the classic tell
    let control = 0;
    for (const byte of slice) {
      // Tab/LF/CR (9, 10, 13) are ordinary text; everything else below 0x20 is not.
      if (byte < 7 || (byte > 13 && byte < 32)) control += 1;
    }
    return control / slice.length > 0.3;
  } finally {
    await handle.close();
  }
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index < 0 ? '' : name.slice(index).toLowerCase();
}

function mimeTypeOf(name: string, type: FileEntry['type']): string | null {
  if (type !== 'file') return null;
  const ext = extensionOf(name);
  return TEXT_EXTENSIONS[ext] ?? BINARY_EXTENSIONS[ext] ?? null;
}

async function toFileEntry(
  absolutePath: string,
  relativePath: string,
  allowEdit = true,
): Promise<FileEntry> {
  const st = await lstat(absolutePath);
  const name = path.basename(absolutePath);
  const type: FileEntry['type'] = st.isSymbolicLink()
    ? 'symlink'
    : st.isDirectory()
      ? 'directory'
      : 'file';

  const ext = extensionOf(name);
  const knownBinary = Object.hasOwn(BINARY_EXTENSIONS, ext);

  // Sniffing is skipped whenever the answer is already known cheaply: a directory or
  // symlink is never editable, an oversized file is never editable, and a file whose
  // extension already says "binary" does not need its bytes read to confirm that. Every
  // other file — including a `.txt` that turns out to be garbage — gets a real look.
  const editable =
    allowEdit &&
    st.isFile() &&
    st.nlink === 1 &&
    st.size <= LIMITS.maxFileEditBytes &&
    !knownBinary &&
    !(await sniffIsBinary(absolutePath));

  return {
    name,
    path: relativePath,
    type,
    sizeBytes: st.size,
    mode: (st.mode & 0o7777).toString(8).padStart(4, '0'),
    modifiedAt: st.mtime.toISOString(),
    mimeType: mimeTypeOf(name, type),
    editable,
  };
}

function buildEntry(resolved: ResolvedServerPath): Promise<FileEntry> {
  return toFileEntry(resolved.absolute, resolved.relative);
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
  if (!resolved.exists) throw notFound('folder');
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
    entries: page.entries.map(({ modifiedMs, ...entry }) => ({
      ...entry,
      path: posixJoin(resolved.relative, entry.name),
      modifiedAt: new Date(modifiedMs).toISOString(),
      mimeType: mimeTypeOf(entry.name, entry.type),
    })),
  };
}

/** Read is capped independently of the write cap: a log a human wants to *view* is
 * routinely bigger than one Platter will let them save back through the editor. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

export async function readServerFile(serverId: string, relPath: string): Promise<ReadFileResponse> {
  const resolved = await resolveServerPath(serverId, relPath);
  if (!resolved.exists) throw notFound('file');
  const { handle, stat } = await openRegular(resolved.absolute);
  try {
    const toRead = Math.min(stat.size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(toRead);
    let read = 0;
    while (read < toRead) {
      const { bytesRead } = await handle.read(buffer, read, toRead - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return {
      path: resolved.relative,
      content: buffer.toString('utf8', 0, read),
      sizeBytes: stat.size,
      truncated: stat.size > MAX_READ_BYTES,
      mimeType: mimeTypeOf(path.basename(resolved.absolute), 'file'),
    };
  } finally {
    await handle.close();
  }
}

/** For the download route: raw handle on the file plus enough metadata for the headers. */
export interface DownloadableFile {
  stream: Readable;
  name: string;
  sizeBytes: number;
  mimeType: string | null;
}

export async function getServerFileForDownload(
  serverId: string,
  relPath: string,
): Promise<DownloadableFile> {
  const resolved = await resolveServerPath(serverId, relPath);
  if (!resolved.exists) throw notFound('file');
  const { handle, stat } = await openRegular(resolved.absolute);
  const name = path.basename(resolved.absolute);
  return {
    stream: handle.createReadStream({ end: Math.max(stat.size - 1, 0) }),
    name,
    sizeBytes: stat.size,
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

async function atomicWrite(
  targetAbsolute: string,
  write: (file: FileHandle) => Promise<void>,
  createOnly: boolean,
): Promise<void> {
  const temp = path.join(path.dirname(targetAbsolute), `.platter-tmp-${randomUUID()}`);
  let owned = false;
  try {
    const file = await open(temp, 'wx', 0o600);
    owned = true;
    try {
      await write(file);
      await file.sync();
    } finally {
      await file.close();
    }
    // link is an exclusive, same-filesystem publish even if a game creates
    // this name while the upload is in flight. Only an explicit save replaces it.
    if (createOnly) await link(temp, targetAbsolute);
    else {
      await rename(temp, targetAbsolute);
      owned = false;
    }
  } catch (error) {
    throw translateFsError(error, 'Could not save that file.');
  } finally {
    if (owned) await rm(temp, { force: true }).catch(() => undefined);
  }
}

async function assertWritableFileTarget(
  resolved: ResolvedServerPath,
  createOnly: boolean,
): Promise<void> {
  if (resolved.isRoot) throw badRequest('The server root cannot be written to as a file.');
  if (resolved.exists) {
    if (createOnly) throw alreadyExists('file or folder');
    const stat = await lstat(resolved.absolute);
    if (!stat.isFile() || stat.nlink !== 1)
      throw conflict('Choose a regular file without hard links.');
  } else if (resolved.missing.length > 1) {
    throw notFound('folder');
  }
}

export const writeServerFile = fileEdit(writeTextFile);
async function writeTextFile(
  serverId: string,
  relPath: string,
  content: string,
  createOnly = false,
): Promise<FileEntry> {
  const resolved = await resolveServerPath(serverId, relPath);
  await assertWritableFileTarget(resolved, createOnly);
  await atomicWrite(resolved.absolute, (file) => file.writeFile(content, 'utf8'), createOnly);
  return buildEntry(resolved);
}

/**
 * The multipart upload path. `stream.truncated` is set by `@fastify/busboy` once the part
 * exceeds the configured `fileSize` limit — checked after the pipe finishes, per its own
 * docs, since it is only reliable once the stream has ended.
 */
export async function writeServerFileStream(
  serverId: string,
  relPath: string,
  stream: Readable & { truncated?: boolean },
  createOnly = false,
): Promise<FileEntry> {
  return withDataEdit(serverId, async () => {
    const resolved = await resolveServerPath(serverId, relPath);
    await assertWritableFileTarget(resolved, createOnly);
    await atomicWrite(
      resolved.absolute,
      async (file) => {
        await file.writeFile(stream);
        if (stream.truncated) {
          throw new PlatterError('payload_too_large', 'That file is larger than the upload limit.');
        }
      },
      createOnly,
    );
    return buildEntry(resolved);
  }).catch((error: unknown) => {
    // Multipart must consume the part even when the guard refused it before piping.
    if (!stream.destroyed) stream.resume();
    throw error;
  });
}

// ---------------------------------------------------------------------------
// Directories, rename, copy, delete
// ---------------------------------------------------------------------------

export const createServerDirectory = fileEdit(createDirectory);
async function createDirectory(serverId: string, relPath: string): Promise<FileEntry> {
  const resolved = await resolveServerPath(serverId, relPath);
  // The root always exists, so this also catches an attempt to "create" it.
  if (resolved.exists) throw alreadyExists('file or folder');
  if (resolved.missing.length > 1) throw notFound('parent folder');

  try {
    await mkdir(resolved.absolute);
  } catch (error) {
    throw translateFsError(error, 'Could not create that folder.');
  }
  return buildEntry(resolved);
}

export const renameServerPath = fileEdit(renamePath);
async function renamePath(serverId: string, from: string, to: string): Promise<FileEntry> {
  // Same rule as delete: renaming a shortcut moves the shortcut, not what it points at.
  const link = await resolveLinkItself(serverId, from);
  const source = link ?? (await resolveSourceForRename(serverId, from));

  const dst = await resolveServerPath(serverId, to);
  if (dst.isRoot) throw badRequest('Cannot rename onto the server root.');
  if (dst.exists) throw alreadyExists('file or folder');
  if (dst.missing.length > 1) throw notFound('destination folder');

  try {
    await rename(source.absolute, dst.absolute);
  } catch (error) {
    throw translateFsError(error, 'Could not rename that.');
  }
  return buildEntry(dst);
}

async function resolveSourceForRename(
  serverId: string,
  from: string,
): Promise<{ absolute: string; relative: string }> {
  const src = await resolveServerPath(serverId, from);
  if (src.isRoot) throw badRequest('The server root cannot be renamed.');
  if (!src.exists) throw notFound('file or folder');
  return src;
}

export const copyServerPath = fileEdit(copyPath);
async function copyPath(serverId: string, from: string, to: string): Promise<FileEntry> {
  const src = await resolveServerPath(serverId, from);
  if (!src.exists) throw notFound('file or folder');

  const dst = await resolveServerPath(serverId, to);
  if (dst.isRoot) throw badRequest('Cannot copy onto the server root.');
  if (dst.exists) throw alreadyExists('file or folder');
  if (dst.missing.length > 1) throw notFound('destination folder');

  try {
    // `dereference: false` (the default) copies a symlink as a symlink rather than
    // resolving it. If that symlink escapes the sandbox, the escape is caught the next
    // time anything here tries to *access* it — exactly as it would be for one uploaded
    // directly — so copying does not need to special-case it.
    await cp(src.absolute, dst.absolute, { recursive: true, force: false, errorOnExist: true });
  } catch (error) {
    throw translateFsError(error, 'Could not copy that.');
  }
  return buildEntry(dst);
}

export const deleteServerPaths = fileEdit(deletePaths);
async function deletePaths(
  serverId: string,
  relPaths: readonly string[],
): Promise<{ deleted: string[] }> {
  const deleted: string[] = [];
  for (const relPath of relPaths) {
    // A link is unlinked, never followed — see `resolveLinkItself`. This also makes a link
    // pointing outside the sandbox removable, which resolving it never could.
    const link = await resolveLinkItself(serverId, relPath);
    if (link) {
      try {
        await rm(link.absolute, { force: true });
      } catch (error) {
        throw translateFsError(error, `Could not delete ${link.relative}.`);
      }
      deleted.push(link.relative);
      continue;
    }

    const resolved = await resolveServerPath(serverId, relPath);
    if (resolved.isRoot) throw badRequest('The server root cannot be deleted.');
    if (!resolved.exists) continue; // already gone: deleting is idempotent, not an error
    try {
      await rm(resolved.absolute, { recursive: true });
    } catch (error) {
      throw translateFsError(error, `Could not delete ${resolved.relative}.`);
    }
    deleted.push(resolved.relative);
  }
  return { deleted };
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

function archivePath(value: string): string {
  const result = serverPathSchema.safeParse(value);
  if (!result.success || result.data.startsWith('/'))
    throw badRequest('Choose a path inside the server folder.');
  const normalized = path.posix.normalize(result.data).replace(/\/$/, '');
  return normalized === '.' ? '' : normalized;
}

async function fileArchive(
  serverId: string,
  job: FileArchive,
  { maxTotalBytes = LIMITS.maxUploadBytes, signal }: ArchiveOptions,
): Promise<FileEntry> {
  assertFilesIdle(serverId);
  async function publish(): Promise<FileEntry> {
    signal?.throwIfAborted();
    const root = await serverRoot(serverId);
    signal?.throwIfAborted();
    // Usage is keyed by the configured directory, which can differ from
    // its canonical pathname (for example, /tmp on macOS).
    const result = await runFileArchive({ ...job, root, maxBytes: maxTotalBytes }).finally(() =>
      invalidateDiskUsage(serverDataDir(serverId)),
    );
    if (result.warning) getLogHub(serverId).system(result.warning);

    const output = await resolveServerPath(serverId, job.destination);
    const changed = () =>
      conflict('The destination changed. Refresh the folder to check the result.');
    if (!output.exists || output.relative !== job.destination || output.root !== root)
      throw changed();
    // Both directories and archives with custom filenames are non-editable.
    const entry = await toFileEntry(output.absolute, output.relative, false);
    if (entry.type !== (job.op === 'compress' ? 'file' : 'directory')) throw changed();
    return entry;
  }

  // Match backup and restore lock order. A queued job holds no server lock,
  // and the game can keep running while edits and deletion are excluded.
  return withArchiveSlot(
    () => withServerLock(serverId, () => withSnapshotGuard(serverId, publish)),
    signal,
  );
}

export async function compressServerPaths(
  serverId: string,
  relPaths: readonly string[],
  destination?: string,
  options: ArchiveOptions = {},
): Promise<FileEntry> {
  const paths = relPaths.map(archivePath);
  return fileArchive(
    serverId,
    {
      op: 'compress',
      paths,
      destination: archivePath(destination ?? defaultArchiveName(paths[0] ?? '')),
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
      archive: archivePath(relPath),
      destination: archivePath(destinationRelPath),
    },
    options,
  );
}
