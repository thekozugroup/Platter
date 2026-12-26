import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { PlatterError } from '@platter/shared';
import { z } from 'zod';
import { readNativeFile, writeNativeFile } from '../lib/file-stream.js';
import { runNative } from '../lib/native.js';
import { invalidateDiskUsage } from '../lib/storage.js';
import { workerPool } from '../lib/worker-pool.js';
import { internal } from '../lib/errors.js';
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
  if (
    !Number.isSafeInteger(file.sizeBytes) ||
    file.sizeBytes < 0 ||
    (file.sha512 !== null && !/^[a-f0-9]{128}$/i.test(file.sha512)) ||
    (file.sha1 !== null && !/^[a-f0-9]{40}$/i.test(file.sha1)) ||
    (file.sha512 === null && file.sha1 === null)
  ) {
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
  // The API owns the server root. Child directories belong to the game
  // and must be opened one component at a time by the worker.
  await mkdir(root, { recursive: true });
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
    if (request.signal?.aborted) throw error;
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
    if (!result.sha512 || !result.sha1)
      throw internal('No verification result for ' + relativePath + '.');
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
    if (error instanceof PlatterError) throw fileError(relativePath, error);
    throw error;
  } finally {
    content.destroy();
    invalidateDiskUsage(root);
  }
}

type Fingerprint = Pick<ModFile, 'sizeBytes' | 'sha512' | 'sha1'>;
function fingerprint({ sizeBytes, sha512, sha1 }: Fingerprint): Fingerprint {
  return { sizeBytes, sha512, sha1 };
}

function fileError(file: string, error: PlatterError) {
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
    );
    if (sizeBytes > MAX_MANIFEST_BYTES) {
      stream.destroy();
      throw new PlatterError('conflict', 'The mod manifest exceeds the 2 MiB limit.');
    }
    bytes = await buffer(stream);
    if (bytes.length !== sizeBytes)
      throw new PlatterError('conflict', 'The mod manifest changed during the read.');
  } catch (error) {
    if (error instanceof PlatterError && error.code === 'not_found') return [];
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    if (forEdit) throw invalid();
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || !('mods' in parsed) || !Array.isArray(parsed.mods)) {
    if (forEdit) throw invalid();
    return [];
  }
  if (forEdit && 'version' in parsed && parsed.version !== MANIFEST_VERSION) {
    throw new PlatterError('conflict', 'This version of .platter/mods.json is not supported.');
  }
  const entries: unknown[] = parsed.mods;
  if (forEdit && entries.length > MAX_TRACKED_MODS) throw invalid();
  const mods: InstalledMod[] = [];
  const keys = new Set<string>();
  for (const entry of entries.slice(0, MAX_TRACKED_MODS)) {
    const result = installedModSchema.safeParse(entry);
    if (!result.success) {
      if (forEdit) throw invalid();
      continue;
    }
    if (forEdit) {
      const mod = result.data;
      const key = mod.source + '/' + mod.projectId;
      if (safeModFilename(mod.filename) !== mod.filename || keys.has(key)) throw invalid();
      keys.add(key);
    }
    mods.push(result.data);
  }
  return mods;
}

async function writeModManifest(serverId: string, mods: readonly InstalledMod[]): Promise<void> {
  const root = serverDataDir(serverId);
  await mkdir(root, { recursive: true });
  const body = JSON.stringify({ version: MANIFEST_VERSION, mods }, null, 2);
  if (Buffer.byteLength(body) > MAX_MANIFEST_BYTES)
    throw new PlatterError('conflict', 'The mod manifest exceeds the 2 MiB limit.');
  const result = await writeNativeFile(
    { root, path: MANIFEST_FILE, createOnly: false, blueprint: true },
    body,
  );
  if (result.warning) console.warn(result.warning);
  invalidateDiskUsage(root);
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
): Promise<InstalledMod[]> {
  return withManifestLock(serverId, async () => {
    const existing = await readModManifest(serverId, true);
    const next = existing.filter(
      (mod) => !(mod.source === record.source && mod.projectId === record.projectId),
    );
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
    await writeModManifest(serverId, next);
    return next;
  });
}

/** Drops a record and returns it, or null when nothing was tracked for that project. */
export function forgetInstalledMod(
  serverId: string,
  source: ModSource,
  projectId: string,
): Promise<InstalledMod | null> {
  return withManifestLock(serverId, async () => {
    const existing = await readModManifest(serverId, true);
    const removed =
      existing.find((mod) => mod.source === source && mod.projectId === projectId) ?? null;
    if (!removed) return null;
    await writeModManifest(
      serverId,
      existing.filter((mod) => mod !== removed),
    );
    return removed;
  });
}

/**
 * A same-name update would otherwise replace the only old copy before a
 * manifest write could fail. Keep one verified copy outside the game. Never
 * hold an open download through the network request or the manifest read.
 */
async function copyTrackedJar(
  from: string,
  to: string,
  old: InstalledMod,
  replace?: DownloadedMod,
): Promise<boolean> {
  const relative = old.target + '/' + safeModFilename(old.filename);
  let source;
  try {
    source = await readNativeFile(from, relative, null);
  } catch (error) {
    if (!replace && error instanceof PlatterError && error.code === 'not_found') return false;
    throw error;
  }
  try {
    if (source.sizeBytes > MAX_MOD_FILE_BYTES)
      throw new PlatterError('conflict', relative + ' exceeds the size of an installed JAR.');
    if (!replace) await mkdir(path.join(to, old.target));
    const result = await writeNativeFile(
      {
        root: to,
        path: relative,
        createOnly: !replace,
        jar: { expected: fingerprint(old), previous: replace && fingerprint(replace) },
      },
      source.stream,
    );
    if (result.warning) {
      console.warn(result.warning);
      throw new Error(result.warning);
    }
    return true;
  } catch (error) {
    if (error instanceof PlatterError) throw fileError(relative, error);
    throw error;
  } finally {
    source.stream.destroy();
  }
}

const installations = workerPool(4, 12, 'Too many mods are being installed. Try again shortly.');

/** A JAR and the manifest are separate publications. Compensate for an
 * ordinary manifest error, leaving a recoverable copy if rollback fails. */
export function installAndRecord(
  request: InstallFileRequest,
  record: (jar: DownloadedMod) => Promise<InstalledMod>,
): Promise<InstalledMod> {
  return installations(async () => {
    const { serverId, target, previous } = request;
    const root = serverDataDir(serverId);
    let backup: string | undefined;
    let preserve = false;
    try {
      let replaced = false;
      if (previous) {
        backup = await mkdtemp(path.join(path.dirname(root), '.platter-jar-'));
        replaced = await copyTrackedJar(root, backup, previous);
      }
      const file = await installModFile({ ...request, previous: replaced ? previous : undefined });
      try {
        return await record(file);
      } catch (error) {
        try {
          if (replaced && backup && previous) {
            await copyTrackedJar(backup, root, previous, file);
          } else {
            await removeModFile(serverId, target, file.filename, file);
          }
        } catch (rollback) {
          preserve = replaced;
          const recovery =
            preserve && backup
              ? ' The previous JAR is in ' +
                path.basename(backup) +
                '/' +
                file.relativePath +
                ' in the servers folder.'
              : '';
          throw internal(
            'Could not save the manifest or roll back ' +
              file.relativePath +
              '. Check this file before starting the server.' +
              recovery,
            new AggregateError([error, rollback]),
          );
        }
        throw internal(
          'Could not save the mod manifest for ' +
            file.relativePath +
            '. The JAR change was undone.',
          error,
        );
      }
    } finally {
      if (backup && !preserve)
        await rm(backup, { recursive: true, force: true }).catch(() =>
          console.warn('Could not remove a private mod backup in the servers folder.'),
        );
    }
  }, request.signal);
}
