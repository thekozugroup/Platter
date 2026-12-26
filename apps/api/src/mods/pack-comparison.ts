import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  PlatterError,
  modpackComparisonSchema,
  type CompareModpackRequest,
  type ModpackComparison,
} from '@platter/shared';
import { config } from '../config.js';
import { nativeExecutable, nativeResult, nativeUnavailable } from '../lib/native.js';
import { resolveComparisonArchives, type PackSelection } from './modpack-catalog.js';
import { modrinthUserAgent } from './modrinth.js';

type Pair = Awaited<ReturnType<typeof resolveComparisonArchives>>;
type Archive = Pair['current'];

const active = new Set<string>();
const TIMEOUT_MS = 180_000;
const MAX_REPORT = 512 * 1024;

function unavailable(message: string) {
  return new PlatterError('service_unavailable', message);
}

function checkLocation({ url }: Archive, projectId: string, versionId: string): void {
  // Only the verified catalogue supplies a location. Neither a caller nor
  // files inside an index can instruct the panel to fetch other resources.
  const location = new URL(url);
  if (
    location.origin !== 'https://cdn.modrinth.com' ||
    location.username ||
    location.password ||
    location.hash ||
    !location.pathname.startsWith(`/data/${projectId}/versions/${versionId}/`) ||
    !location.pathname.toLowerCase().endsWith('.mrpack')
  )
    throw unavailable(
      'The download location of this Modrinth release is unavailable for comparison.',
    );
}

async function* download({ url, size }: Archive, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch(url, {
    redirect: 'error',
    signal,
    headers: { 'accept-encoding': 'identity', 'user-agent': modrinthUserAgent() },
  });
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if (
    response.status !== 200 ||
    !response.body ||
    (encoding && encoding !== 'identity') ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) !== size))
  ) {
    await response.body?.cancel().catch(() => {});
    throw unavailable(
      'Modrinth did not return the expected pack archive. Check for updates again.',
    );
  }

  let bytes = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > size) throw unavailable('A pack archive was larger than its published size.');
    yield chunk;
  }
  if (bytes !== size) throw unavailable('A pack archive was shorter than its published size.');
}

async function* request({ current, target }: Pair, signal: AbortSignal) {
  // The worker has no network access requirement. Send the exact byte counts
  // and digests before the archive data. Never forward a URL or credential.
  const header = ({ size, sha512, loader, gameVersion }: Archive) => ({
    size,
    sha512,
    loader,
    gameVersion,
  });
  yield Buffer.from(
    JSON.stringify({ current: header(current), target: header(target), includeOverrides: true }) +
      '\n',
  );
  yield* download(current, signal);
  yield* download(target, signal);
}

async function compare(pair: Pair, signal: AbortSignal): Promise<ModpackComparison> {
  signal.throwIfAborted();
  // One anonymous scratch file on Platter's data volume. Keep /tmp and
  // the Node heap out of the path for large packs on memory-limited hosts.
  const worker = spawn(nativeExecutable('platter-modpacks'), ['compare'], {
    env: { TMPDIR: config.dataDir },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const stopped = new AbortController();
  const transfer = AbortSignal.any([signal, stopped.signal]);
  const chunks: Buffer[] = [];
  let received = 0;
  let failure: unknown;
  const kill = () => {
    worker.kill('SIGKILL');
  };
  const fail = (error: unknown) => {
    failure = error;
    kill();
  };
  worker.on('error', (error) => {
    failure = error;
  });
  worker.stdout.on('error', fail);
  worker.stdout.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received > MAX_REPORT) return fail(new Error('Oversized pack comparison result'));
    chunks.push(chunk);
  });
  const closed = new Promise<number | null>((resolve) => {
    worker.once('close', (code) => {
      stopped.abort();
      resolve(code);
    });
  });
  signal.addEventListener('abort', kill, { once: true });
  try {
    // A rejected first archive may close the worker's pipe early. Settle both
    // the upload and process before releasing this server's admission slot.
    const sent = pipeline(
      Readable.from(request(pair, transfer), { objectMode: false }),
      worker.stdin,
      { signal: transfer },
    ).catch((error: unknown) => error);
    const [code, inputError] = await Promise.all([closed, sent]);
    signal.throwIfAborted();
    if (failure || code !== 0) throw nativeUnavailable(failure);
    if (inputError instanceof PlatterError) throw inputError;
    const result = nativeResult(Buffer.concat(chunks).toString('utf8'), modpackComparisonSchema);
    if (inputError) throw unavailable('The pack download was interrupted. Try again.');
    return result;
  } finally {
    signal.removeEventListener('abort', kill);
  }
}

export async function compareIndexedFiles(
  serverId: string,
  selection: PackSelection,
  input: CompareModpackRequest,
  signal: AbortSignal,
): Promise<ModpackComparison> {
  // A comparison can transfer up to 512 MiB. Never queue an unbounded number
  // of jobs or compete with a second review of the same server.
  if (active.has(serverId) || active.size >= 2)
    throw new PlatterError(
      'rate_limited',
      'A pack comparison is already in progress. Try again shortly.',
    );
  active.add(serverId);
  const budget = AbortSignal.timeout(TIMEOUT_MS);
  const combined = AbortSignal.any([signal, budget]);
  try {
    const pair = await resolveComparisonArchives(selection, input, combined);
    checkLocation(pair.current, input.projectId, input.expectedVersion);
    checkLocation(pair.target, input.projectId, input.versionId);
    return await compare(pair, combined);
  } catch (error) {
    signal.throwIfAborted();
    if (budget.aborted)
      throw unavailable('Comparing these pack releases took too long. Try again later.');
    if (error instanceof PlatterError) throw error;
    throw unavailable('Could not download both releases from Modrinth. Try again later.');
  } finally {
    active.delete(serverId);
  }
}
