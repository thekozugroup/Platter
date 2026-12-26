import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { PlatterError } from '@platter/shared';
import { z } from 'zod';
import {
  copyNativeJar,
  readNativeFile,
  UnconfirmedWrite,
  verifyNativeJars,
  writeNativeFile,
} from '../lib/file-stream.js';
import { runNative } from '../lib/native.js';
import { invalidateDiskUsage, launchRoot } from '../lib/storage.js';
import { workerPool } from '../lib/worker-pool.js';
import { internal, invalidState } from '../lib/errors.js';
import { serverDataDir } from '../lib/paths.js';
import {
  hasJarPath,
  installedModSchema,
  type InstalledMod,
  type ModInstallTarget,
} from './resolve.js';
import type { ModFile, ModSource } from './registry.js';

/**
 * Downloading and recording a mod.
 *
 * A mod jar is arbitrary code the game server will execute with the container's full
 * privileges, so the download path is written as a supply-chain boundary rather than as a
 * file copy:
 *
 * - the URL must be HTTPS and must belong to the source's own CDN, so a compromised or
 *   spoofed API response cannot redirect the download at an attacker's host;
 * - the body is hashed while it streams and the digest is compared against the one the
 *   provider published **before** the file is moved into the server's directory — an
 *   unverified jar never exists at a path the game will scan;
 * - the transfer is capped, so a hostile Content-Length (or none at all) cannot fill the
 *   node's disk.
 *
 * The storage worker stages outside the game volume and verifies the byte
 * count and every supplied checksum before publishing the complete file.
 */

/** Generous for a single mod, far below anything that threatens a node's disk. */
export const MAX_MOD_FILE_BYTES = 256 * 1024 * 1024;

/**
 * Where each source is allowed to serve files from.
 *
 * This is the control that makes the rest meaningful. Without it the installer downloads
 * whatever host the API response names, and the API response is exactly the thing an attacker
 * with a foothold upstream — or on the network path — would forge.
 */
const ALLOWED_DOWNLOAD_HOSTS: Record<ModSource, readonly string[]> = {
  modrinth: ['cdn.modrinth.com'],
  curseforge: ['edge.forgecdn.net', 'mediafilez.forgecdn.net', 'media.forgecdn.net'],
};

/** Manifest lives beside the jars so a backup restore rolls both back together. */
const MANIFEST_FILE = '.platter/mods.json';
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MANIFEST_VERSION = 1;

/** A server with more mods than this is not a case Platter's approval flow is for. */
export const MAX_TRACKED_MODS = 512;

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_FILENAME_LENGTH = 200;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Returns the file name to write, or throws if it is not a plain jar name.
 *
 * The name comes from a third-party API and is used to build a path, so it is checked rather
 * than sanitised: quietly rewriting `../../etc/cron.d/x` into something safe would hide the
 * fact that a provider handed us a traversal. Surrounding whitespace is the one thing that is
 * trimmed, and the trimmed name is what callers must use — validating one string and writing
 * a different one is how these checks get bypassed.
 */
export function safeModFilename(filename: string): string {
  const trimmed = filename.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FILENAME_LENGTH) {
    throw new PlatterError('bad_request', 'That mod file has an unusable name.');
  }
  if (trimmed !== path.basename(trimmed) || trimmed.startsWith('.')) {
    throw new PlatterError('bad_request', 'That mod file name is not a plain file name.');
  }
  // eslint-disable-next-line no-control-regex -- the point is to reject control characters
  if (/[\u0000-\u001f\u007f/\\]/.test(trimmed)) {
    throw new PlatterError(
      'bad_request',
      'That mod file name contains characters Platter will not write.',
    );
  }
  if (!trimmed.toLowerCase().endsWith('.jar')) {
    throw new PlatterError(
      'bad_request',
      'Platter only installs .jar files into mods and plugins.',
    );
  }
  return trimmed;
}

export function modDirectory(serverId: string, target: ModInstallTarget): string {
  return path.join(serverDataDir(serverId), target);
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

function assertAllowedUrl(source: ModSource, rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PlatterError('service_unavailable', 'That mod has no usable download link.', {
      retryable: false,
    });
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new PlatterError('service_unavailable', 'Platter only downloads mods over HTTPS.', {
      retryable: false,
    });
  }
  if (!ALLOWED_DOWNLOAD_HOSTS[source].includes(url.hostname.toLowerCase())) {
    // Deliberately loud: this is a security event, not a transient failure.
    throw new PlatterError(
      'service_unavailable',
      `${source} pointed the download at ${url.hostname}, which is not one of its file hosts. Platter refused it.`,
      { retryable: false },
    );
  }
  if (!hasJarPath(url)) {
    throw new PlatterError(
      'bad_request',
      'Choose a .jar download for an individual mod or plugin.',
    );
  }
  return url;
}

/** A CDN may legitimately bounce a download between its own hosts; nobody needs more. */
const MAX_DOWNLOAD_REDIRECTS = 5;

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

/**
 * Fetches `url`, following redirects **by hand** so every hop is re-checked.
 *
 * `redirect: 'follow'` validates only the first URL: the host allowlist above is then one
 * open redirect on the CDN away from being a blind-GET primitive pointed at whatever an
 * upstream response names — including link-local metadata addresses on the node. Following
 * manually is what makes the allowlist a property of the whole transfer rather than of its
 * first request.
 */
async function fetchAllowedUrl(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  source: ModSource,
  url: URL,
  signal: AbortSignal,
): Promise<Response> {
  let target = url;
  for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop += 1) {
    const response = await fetchImpl(target.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal,
    });
    if (!REDIRECT_STATUSES.includes(response.status)) return response;

    const location = response.headers.get('location');
    if (location === null) return response;
    await response.body?.cancel().catch(() => undefined);
    // Relative locations are resolved against the hop that sent them, then re-validated
    // like any other URL — a relative redirect can still change host via `//evil.example`.
    let next: URL;
    try {
      next = new URL(location, target);
    } catch {
      throw new PlatterError(
        'service_unavailable',
        'That mod download redirected somewhere unusable.',
        {
          retryable: false,
        },
      );
    }
    target = assertAllowedUrl(source, next.toString());
  }
  throw new PlatterError('service_unavailable', 'That mod download redirected too many times.', {
    retryable: false,
  });
}

export interface DownloadedMod {
  /** The validated name actually written, which may differ from the provider's by whitespace. */
  filename: string;
  absolutePath: string;
  /** Path relative to the server's data volume, e.g. `mods/sodium-0.6.0.jar`. */
  relativePath: string;
  sizeBytes: number;
  sha512: string;
  sha1: string;
}

export interface InstallFileRequest {
  serverId: string;
  target: ModInstallTarget;
  source: ModSource;
  file: ModFile;
  /** Only the same project at the same path may be replaced. */
  previous?: InstalledMod;
  signal?: AbortSignal;
  /** Injected by tests; production uses global fetch. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Streams a mod file into place, verifying the published checksum before it lands.
 *
 * Returns the digests it computed so the caller can record them: a later integrity check, or
 * an update that needs to know whether the file on disk is still the one Platter installed,
 * has something to compare against.
 */
export async function installModFile(request: InstallFileRequest): Promise<DownloadedMod> {
  const { serverId, target, source, file } = request;
  const fetchImpl = request.fetch ?? ((input, init) => fetch(input, init));

  const filename = safeModFilename(file.filename);

  if (target !== 'mods' && target !== 'plugins')
    throw new PlatterError('bad_request', 'Choose mods or plugins.');
  if (!validFingerprint(file)) {
    throw new PlatterError(
      'service_unavailable',
      `${source} did not publish a valid size and checksum for ${filename}, so Platter cannot verify it.`,
      { retryable: false },
    );
  }
  if (file.sizeBytes > MAX_MOD_FILE_BYTES) {
    throw new PlatterError(
      'payload_too_large',
      `${filename} is larger than the ${Math.round(MAX_MOD_FILE_BYTES / 1024 / 1024)} MB Platter will download.`,
    );
  }

  const url = assertAllowedUrl(source, file.url);
  const root = serverDataDir(serverId);
  const relativePath = target + '/' + filename;
  const previous = request.previous;
  if (
    previous &&
    (previous.source !== source || previous.filename !== filename || previous.target !== target)
  ) {
    throw new PlatterError('conflict', 'Installation record does not own ' + relativePath + '.');
  }
  // Provisioning owns the root. Create only the mod or plugin folder
  // beneath it so a lost volume cannot turn into a new world.
  try {
    await runNative(
      'platter-storage',
      [JSON.stringify({ op: 'mkdir', root, path: target })],
      z.object({ type: z.literal('directory') }),
      { timeoutMs: 15000 },
    );
  } catch (error) {
    if (!(error instanceof PlatterError && error.code === 'already_exists')) throw error;
  }
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetchAllowedUrl(fetchImpl, source, url, signal);
  } catch (error) {
    if (error instanceof PlatterError) throw error;
    throw new PlatterError('service_unavailable', `Could not download ${filename}.`, {
      retryable: true,
      cause: error,
    });
  }

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new PlatterError(
      'service_unavailable',
      `Downloading ${filename} failed (${response.status}).`,
      { retryable: response.status >= 500 },
    );
  }

  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_MOD_FILE_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new PlatterError('payload_too_large', `${filename} is too large to install.`);
  }

  const content = Readable.fromWeb(response.body);
  // A failed response can arrive while the worker pool is still queued.
  content.on('error', () => {});
  try {
    const result = await writeNativeFile(
      {
        root,
        path: relativePath,
        createOnly: !previous,
        jar: { expected: fingerprint(file), previous: previous && fingerprint(previous) },
      },
      content,
      signal,
    );
    if (!result.sha512 || !result.sha1) throw new UnconfirmedWrite(relativePath);
    if (result.warning) console.warn(result.warning);
    return {
      filename,
      relativePath,
      absolutePath: path.join(root, relativePath),
      sizeBytes: result.sizeBytes,
      sha512: result.sha512,
      sha1: result.sha1,
    };
  } catch (error) {
    if (error instanceof UnconfirmedWrite) throw error;
    if (content.errored || (signal.aborted && error === signal.reason)) {
      throw new PlatterError(
        'service_unavailable',
        'The download of ' + filename + ' was interrupted. Try again.',
        {
          cause: error,
          retryable: true,
        },
      );
    }
    if (error instanceof PlatterError) throw fileError(relativePath, error);
    throw error;
  } finally {
    content.destroy();
    invalidateDiskUsage(root);
  }
}

type Fingerprint = Pick<ModFile, 'sizeBytes' | 'sha512' | 'sha1'>;
function validFingerprint({ sizeBytes, sha512, sha1 }: Fingerprint): boolean {
  return (
    Number.isSafeInteger(sizeBytes) &&
    sizeBytes >= 0 &&
    (sha512 !== null || sha1 !== null) &&
    (sha512 === null || /^[a-f0-9]{128}$/i.test(sha512)) &&
    (sha1 === null || /^[a-f0-9]{40}$/i.test(sha1))
  );
}

function fingerprint({ sizeBytes, sha512, sha1 }: Fingerprint): Fingerprint {
  return { sizeBytes, sha512, sha1 };
}

function fileError(file: string, error: PlatterError) {
  if (error instanceof UnconfirmedWrite) return error;
  return new PlatterError(error.code, file + ' — ' + error.message, {
    cause: error,
    retryable: error.retryable,
  });
}

const removals = workerPool(2, 16, 'Too many mods are being removed. Try again shortly.');

/** Delete only an unchanged tracked JAR. A missing file is already removed. */
export async function removeModFile(
  serverId: string,
  target: ModInstallTarget,
  filename: string,
  expected: Fingerprint,
): Promise<void> {
  const root = serverDataDir(serverId);
  if (safeModFilename(filename) !== filename)
    throw new PlatterError('conflict', 'Check the JAR name in the mod manifest.');
  const relative = target + '/' + filename;
  try {
    const result = await removals(() =>
      runNative(
        'platter-storage',
        [
          JSON.stringify({
            op: 'removejar',
            root,
            path: relative,
            expected: fingerprint(expected),
          }),
        ],
        z.object({ removed: z.boolean(), warning: z.string().max(512).optional() }),
        { timeoutMs: 0 },
      ),
    );
    if (result.warning) console.warn(result.warning);
  } catch (error) {
    if (error instanceof PlatterError) {
      if (error.code === 'not_found') return;
      throw fileError(relative, error);
    }
    throw error;
  } finally {
    invalidateDiskUsage(root);
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/**
 * Serialised per server so two approvals landing at once cannot read-modify-write over each
 * other. In-process only, which is all Platter needs — the API is a single process, and the
 * manifest is only ever written from here.
 */
const manifestLocks = new Map<string, Promise<unknown>>();

function withManifestLock<T>(serverId: string, work: () => Promise<T>): Promise<T> {
  const previous = manifestLocks.get(serverId) ?? Promise.resolve();
  // `then(work, work)` rather than `then(work)`: a failed predecessor must release the queue,
  // not poison every write that comes after it.
  const result = previous.then(work, work);
  const tail = result.catch(() => undefined);
  manifestLocks.set(serverId, tail);
  // Dropped once this is the last entry in the chain, so the map cannot grow with every
  // server the process ever touches.
  void tail.then(() => {
    if (manifestLocks.get(serverId) === tail) manifestLocks.delete(serverId);
  });
  return result;
}

/**
 * Reads the manifest.
 *
 * Entries are validated one at a time and bad ones are dropped rather than failing the read.
 * The file sits inside the server's data volume, which the operator can edit through the file
 * manager and a restore can replace wholesale — a hand-mangled row must cost one forgotten
 * mod, not the entire mods page.
 */
export async function readModManifest(serverId: string, forEdit = false): Promise<InstalledMod[]> {
  return (await loadManifest(serverId, forEdit)).mods;
}

async function loadManifest(
  serverId: string,
  forEdit: boolean,
): Promise<{ mods: InstalledMod[]; revision?: string }> {
  // A listing can safely omit invalid rows. Never write that partial view
  // over the operator's only copy of a damaged or oversized manifest.
  const invalid = () =>
    new PlatterError(
      'conflict',
      'Check .platter/mods.json for invalid or duplicate entries before changing mods.',
    );
  let bytes: Buffer;
  try {
    const { sizeBytes, stream } = await readNativeFile(
      serverDataDir(serverId),
      MANIFEST_FILE,
      MAX_MANIFEST_BYTES,
      undefined,
      'internal',
    );
    if (sizeBytes > MAX_MANIFEST_BYTES) {
      stream.destroy();
      throw new PlatterError('conflict', 'The mod manifest exceeds the 2 MiB limit.');
    }
    bytes = await buffer(stream);
    if (bytes.length !== sizeBytes)
      throw new PlatterError('conflict', 'The mod manifest changed during the read.');
  } catch (error) {
    if (error instanceof PlatterError && error.code === 'not_found') return { mods: [] };
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    if (forEdit) throw invalid();
    return { mods: [] };
  }
  if (!parsed || typeof parsed !== 'object' || !('mods' in parsed) || !Array.isArray(parsed.mods)) {
    if (forEdit) throw invalid();
    return { mods: [] };
  }
  if (forEdit && 'version' in parsed && parsed.version !== MANIFEST_VERSION) {
    throw new PlatterError('conflict', 'This version of .platter/mods.json is not supported.');
  }
  const entries: unknown[] = parsed.mods;
  if (forEdit && entries.length > MAX_TRACKED_MODS) throw invalid();
  const mods: InstalledMod[] = [];
  const keys = new Set<string>();
  const paths = new Set<string>();
  for (const entry of entries.slice(0, MAX_TRACKED_MODS)) {
    const result = installedModSchema.safeParse(entry);
    if (!result.success) {
      if (forEdit) throw invalid();
      continue;
    }
    if (forEdit) {
      const mod = result.data;
      const key = mod.source + '/' + mod.projectId;
      const relative = (mod.target + '/' + mod.filename).normalize('NFC').toLowerCase();
      if (safeModFilename(mod.filename) !== mod.filename || keys.has(key) || paths.has(relative))
        throw invalid();
      keys.add(key);
      paths.add(relative);
    }
    mods.push(result.data);
  }
  return { mods, revision: forEdit ? createHash('sha256').update(bytes).digest('hex') : undefined };
}

async function writeModManifest(
  serverId: string,
  mods: readonly InstalledMod[],
  revision?: string,
): Promise<void> {
  const root = serverDataDir(serverId);
  const body = JSON.stringify({ version: MANIFEST_VERSION, mods }, null, 2);
  if (Buffer.byteLength(body) > MAX_MANIFEST_BYTES)
    throw new PlatterError('conflict', 'The mod manifest exceeds the 2 MiB limit.');
  const result = await writeNativeFile(
    { root, path: MANIFEST_FILE, createOnly: !revision, blueprint: true, ifSha256: revision },
    body,
  );
  if (result.warning) console.warn(result.warning);
  invalidateDiskUsage(root);
}

// The game can edit its volume even with Platter's edit guard held.
// Recheck ownership after a download and compare the whole manifest revision
// in the worker so neither that interval nor the final save loses an edit.
function checkOwnership(current: InstalledMod | null, reviewed: InstalledMod | null | undefined) {
  if (reviewed === undefined) return;
  if (
    current?.target !== reviewed?.target ||
    current?.filename !== reviewed?.filename ||
    current?.versionId !== reviewed?.versionId ||
    current?.sha512 !== reviewed?.sha512 ||
    current?.sha1 !== reviewed?.sha1 ||
    current?.sizeBytes !== reviewed?.sizeBytes
  ) {
    throw new PlatterError('conflict', 'The installation record changed. Review the current mods.');
  }
}

/**
 * Records an install, replacing any earlier record for the same project.
 *
 * Keyed by project rather than by file so an update leaves exactly one row: two rows for one
 * mod would make "is there an update?" ambiguous, and ambiguity there is how a server ends up
 * with two versions of the same jar in `mods/` and refuses to boot.
 */
export function recordInstalledMod(
  serverId: string,
  record: InstalledMod,
  reviewed?: InstalledMod | null,
): Promise<InstalledMod[]> {
  return withManifestLock(serverId, async () => {
    const { mods: existing, revision } = await loadManifest(serverId, true);
    const prior =
      existing.find((mod) => mod.source === record.source && mod.projectId === record.projectId) ??
      null;
    checkOwnership(prior, reviewed);
    const next = existing.filter((mod) => mod !== prior);
    if (
      next.some(
        (other) =>
          other.target === record.target &&
          other.filename.normalize('NFC').toLowerCase() ===
            record.filename.normalize('NFC').toLowerCase(),
      )
    )
      throw new PlatterError('conflict', record.filename + ' belongs to another project.');
    if (next.length >= MAX_TRACKED_MODS) {
      throw new PlatterError(
        'conflict',
        `This server already tracks ${MAX_TRACKED_MODS} mods, which is Platter's limit.`,
      );
    }
    next.push(record);
    await writeModManifest(serverId, next, revision);
    return next;
  });
}

/** Drops a record and returns it, or null when nothing was tracked for that project. */
export function forgetInstalledMod(
  serverId: string,
  source: ModSource,
  projectId: string,
  reviewed?: InstalledMod,
): Promise<InstalledMod | null> {
  return withManifestLock(serverId, async () => {
    const { mods: existing, revision } = await loadManifest(serverId, true);
    const removed =
      existing.find((mod) => mod.source === source && mod.projectId === projectId) ?? null;
    checkOwnership(removed, reviewed);
    if (!removed) return null;
    await writeModManifest(
      serverId,
      existing.filter((mod) => mod !== removed),
      revision,
    );
    return removed;
  });
}

// The only caller of restore is rollback after a manifest failure. Never
// replace an external edit or infer that a lost acknowledgement means failure.
async function copyTrackedJar(
  root: string,
  directory: string,
  old: InstalledMod,
  mode: 'backup' | 'restore' | DownloadedMod,
): Promise<number | null> {
  const relative = old.target + '/' + safeModFilename(old.filename);
  try {
    const result = await copyNativeJar({
      root,
      journal: path.basename(directory),
      path: relative,
      restore: mode !== 'backup',
      expected: fingerprint(old),
      previous: typeof mode === 'object' ? fingerprint(mode) : undefined,
    });
    if (!result.copied) return null;
    if (result.warning) throw new UnconfirmedWrite(relative);
    return result.sizeBytes;
  } catch (error) {
    // An uncertain backup affected only the new private journal.
    if (mode === 'backup' && error instanceof PlatterError && error.code === 'service_unavailable')
      throw new PlatterError(
        'service_unavailable',
        'Could not confirm the backup of ' + relative + '. Check the file and try again.',
        { retryable: true, cause: error },
      );
    if (error instanceof PlatterError) throw fileError(relative, error);
    throw error;
  }
}

// Only on failure. A live copy that still verifies needs no private duplicate.
// A missing, altered or unreadable file requires operator review. Never replay.
async function stillInstalled(
  root: string,
  old: InstalledMod,
  sizeBytes: number,
): Promise<boolean> {
  const entry = {
    path: old.target + '/' + old.filename,
    expected: { ...fingerprint(old), sizeBytes },
  };
  const check = await verifyNativeJars(root, [entry]).catch(() => null);
  return check?.verified === true;
}

const installations = workerPool(4, 12, 'Too many mods are being installed. Try again shortly.');

// A JAR and .platter/mods.json cannot share a filesystem transaction.
// Keep the minimum information needed to reconcile both after an interrupted
// update. The private directory lives outside every game's bind mount.
interface Journal {
  serverId: string;
  before?: InstalledMod;
  after?: { target: ModInstallTarget; file: ModFile };
}

async function syncDirectory(directory: string) {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function withJournal<T>(
  { serverId, before, after }: Journal,
  change: (directory: string, retain: () => void) => Promise<T>,
): Promise<T> {
  const root = serverDataDir(serverId);
  // Even the recovery journal must not be created through a redirected
  // parent. Deferred servers have a directory from provisioning too.
  try {
    await launchRoot(root);
  } catch (error) {
    if (
      error instanceof PlatterError &&
      ['bad_request', 'not_found', 'conflict'].includes(error.code)
    )
      throw invalidState(
        'Game storage is missing or inaccessible. Check the mount or restore a backup before editing mods.',
      );
    throw error;
  }
  const parent = path.dirname(root);
  const directory = await mkdtemp(path.join(parent, '.platter-jar-'));
  let keep = false;
  const retain = () => {
    keep = true;
  };
  try {
    // Only save relative names and digests. Never persist a registry URL,
    // provider response, user identity or authorization header here.
    const entry = (target: ModInstallTarget, file: Fingerprint & { filename: string }) => ({
      path: target + '/' + safeModFilename(file.filename),
      ...fingerprint(file),
    });
    const details = {
      version: 1,
      serverId,
      before: before ? entry(before.target, before) : null,
      after: after ? entry(after.target, after.file) : null,
    };
    await writeFile(path.join(directory, 'operation.json'), JSON.stringify(details), {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    // Flush the entries that make the journal discoverable after a power loss.
    await syncDirectory(directory);
    await syncDirectory(parent);
    return await change(directory, retain);
  } catch (error) {
    if (!(error instanceof UnconfirmedWrite) && !keep) throw error;
    keep = true;
    console.warn(
      'Mod recovery required. Check ' +
        path.basename(directory) +
        ' in the servers directory and the mod manifest before starting the game.',
    );
    const reason =
      error instanceof PlatterError ? error.message : 'The mod change was interrupted.';
    throw new PlatterError(
      error instanceof PlatterError ? error.code : 'internal_error',
      reason +
        ' Check .platter/mods.json and the recovery folder ' +
        path.basename(directory) +
        ' in the servers directory before starting the server.',
      { retryable: false, cause: error },
    );
  } finally {
    if (!keep) {
      await rm(directory, { recursive: true, force: true }).catch(() =>
        console.warn('Could not remove a private mod backup in the servers folder.'),
      );
    }
  }
}

/** Do not compensate for a lost manifest acknowledgement. That write
 * might have succeeded. Keep the old copy for operator reconciliation. */
async function withRollback<T>(
  save: () => Promise<T>,
  rollback: () => Promise<void>,
  retain: () => void,
  relative: string,
  previousPath?: string,
): Promise<T> {
  try {
    return await save();
  } catch (error) {
    if (error instanceof UnconfirmedWrite) throw error;
    try {
      await rollback();
    } catch (undo) {
      retain();
      const previous = previousPath ? ' The previous JAR is in ' + previousPath + '.' : '';
      throw internal(
        'Could not save the manifest or roll back ' + relative + '.' + previous,
        new AggregateError([error, undo]),
      );
    }
    throw internal(
      'Could not save the mod manifest for ' + relative + '. The JAR change was undone.',
      error,
    );
  }
}

export function installAndRecord(
  request: InstallFileRequest & { superseded?: InstalledMod },
  record: (jar: DownloadedMod) => Promise<InstalledMod>,
): Promise<InstalledMod> {
  const { serverId, target, previous, superseded } = request;
  const root = serverDataDir(serverId);
  const before = previous ?? superseded;
  return installations(
    () =>
      withJournal(
        { serverId, before, after: { target, file: request.file } },
        async (directory, retain) => {
          if (
            superseded &&
            (previous ||
              (superseded.target === target &&
                superseded.filename === safeModFilename(request.file.filename)))
          ) {
            throw new PlatterError('conflict', 'Check the old JAR path before updating this mod.');
          }
          // Verify any prior JAR before publishing a differently named update.
          // Retain the copy until obsolete-file cleanup has also finished.
          const saved = before && (await copyTrackedJar(root, directory, before, 'backup'));
          const replacing = saved ? previous : undefined;
          let file: DownloadedMod;
          try {
            file = await installModFile({ ...request, previous: replacing });
          } catch (error) {
            if (
              before &&
              saved &&
              !(error instanceof UnconfirmedWrite) &&
              !(await stillInstalled(root, before, saved))
            )
              retain();
            throw error;
          }
          const result = await withRollback(
            () => record(file),
            async () => {
              if (replacing) await copyTrackedJar(root, directory, replacing, file);
              else await removeModFile(serverId, target, file.filename, file);
            },
            retain,
            file.relativePath,
            replacing ? path.basename(directory) + '/' + file.relativePath : undefined,
          );
          if (superseded && saved) {
            try {
              await removeModFile(serverId, superseded.target, superseded.filename, superseded);
            } catch (error) {
              retain();
              throw new PlatterError(
                'conflict',
                result.filename +
                  ' was installed, but Platter could not remove the old ' +
                  superseded.target +
                  '/' +
                  superseded.filename +
                  '. Review both files.',
                { cause: error },
              );
            }
          }
          return result;
        },
      ),
    request.signal,
  );
}

/** A failed manifest write must not strand a missing JAR. Restore only
 * into an empty slot, leaving any concurrent replacement untouched. */
export function uninstallAndForget(
  serverId: string,
  mod: InstalledMod,
): Promise<InstalledMod | null> {
  return installations(() =>
    withJournal({ serverId, before: mod }, async (directory, retain) => {
      const root = serverDataDir(serverId);
      const saved = await copyTrackedJar(root, directory, mod, 'backup');
      const forget = () => forgetInstalledMod(serverId, mod.source, mod.projectId, mod);
      if (!saved) return forget();
      try {
        await removeModFile(serverId, mod.target, mod.filename, mod);
      } catch (error) {
        if (!(await stillInstalled(root, mod, saved))) retain();
        throw error;
      }
      const relative = mod.target + '/' + mod.filename;
      return withRollback(
        forget,
        async () => {
          await copyTrackedJar(root, directory, mod, 'restore');
        },
        retain,
        relative,
        path.basename(directory) + '/' + relative,
      );
    }),
  );
}
