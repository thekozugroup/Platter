import type { z } from 'zod';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  PlatterError,
  modpackComparisonSchema,
  modpackPreviewContentsSchema,
  type ModpackPreview,
  type PreviewModpackRequest,
  type CheckModpackFilesRequest,
  type CompareModpackRequest,
  type ModpackComparison,
} from '@platter/shared';
import { config } from '../config.js';
import { nativeExecutable, nativeResult, nativeUnavailable } from '../lib/native.js';
import {
  rememberIncompatibleArchive,
  resolveComparisonArchives,
  resolveCurrentArchive,
  type PackSelection,
} from './modpack-catalog.js';
import { checkLocalConfig, configPlanSchema } from './pack-config.js';
import { modrinthUserAgent } from './modrinth.js';

type Pair = Awaited<ReturnType<typeof resolveComparisonArchives>>;
type Archive = Pair['current'];

const active = new Set<string>();
const TIMEOUT_MS = 180_000;
const COMPARISON_LIMIT = 512 * 1024;
const JAR_PLAN_LIMIT = 2 * 1024 * 1024;
const PREVIEW_LIMIT = 32 * 1024;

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

type Review =
  | { operation: 'compare'; source: Pair; includeConfigPlan?: boolean }
  | { operation: 'required-jars'; source: Archive; includeExtraJars?: boolean }
  | { operation: 'preview'; source: Archive };

async function* request(task: Review, signal: AbortSignal) {
  const { source } = task;
  // The worker has no network access requirement. Send the exact byte counts
  // and digests before the archive data. Never forward a URL or credential.
  const header = ({ size, sha512, loader, gameVersion }: Archive) => ({
    size,
    sha512,
    loader,
    gameVersion,
  });
  if ('target' in source) {
    yield Buffer.from(
      JSON.stringify({
        current: header(source.current),
        target: header(source.target),
        includeOverrides: true,
        ...(task.operation === 'compare' && task.includeConfigPlan && { includeConfigPlan: true }),
      }) + '\n',
    );
    yield* download(source.current, signal);
    yield* download(source.target, signal);
  } else {
    const inventory = task.operation === 'required-jars' && task.includeExtraJars;
    yield Buffer.from(
      JSON.stringify({
        ...header(source),
        ...(inventory && { includeExtraJars: true }),
      }) + '\n',
    );
    yield* download(source, signal);
  }
}

async function review<T>(task: Review, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
  const { operation } = task;
  const includeConfigPlan = task.operation === 'compare' && task.includeConfigPlan === true;
  const limit =
    operation === 'compare'
      ? includeConfigPlan
        ? 2 * COMPARISON_LIMIT
        : COMPARISON_LIMIT
      : operation === 'preview'
        ? PREVIEW_LIMIT
        : JAR_PLAN_LIMIT;
  signal.throwIfAborted();
  // One anonymous scratch file on Platter's data volume. Keep /tmp and
  // the Node heap out of the path for large packs on memory-limited hosts.
  const worker = spawn(nativeExecutable('platter-modpacks'), [operation], {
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
    if (received > limit) return fail(new Error('Oversized pack review result'));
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
      Readable.from(request(task, transfer), { objectMode: false }),
      worker.stdin,
      { signal: transfer },
    ).catch((error: unknown) => error);
    const [code, inputError] = await Promise.all([closed, sent]);
    signal.throwIfAborted();
    if (failure || code !== 0) throw nativeUnavailable(failure);
    if (inputError instanceof PlatterError) throw inputError;
    let result: T;
    try {
      result = nativeResult(Buffer.concat(chunks).toString('utf8'), schema);
    } catch (error) {
      if (error instanceof PlatterError) {
        const side = error.details?.['incompatibleArchive']?.[0];
        const { source } = task;
        if ('target' in source) {
          if (side === 'current' || side === 'target') rememberIncompatibleArchive(source[side]);
        } else if (side === 'single') {
          rememberIncompatibleArchive(source);
        }
      }
      throw error;
    }
    if (inputError) throw unavailable('The pack download was interrupted. Try again.');
    return result;
  } finally {
    signal.removeEventListener('abort', kill);
  }
}

const archiveReport = modpackComparisonSchema.omit({ localConfig: true });
const comparisonWithPlan = archiveReport.extend({
  // Case and normalization rules vary across filesystems. If this host cannot
  // safely map the private plan, keep the archive diff and skip every local read.
  configPlan: configPlanSchema.nullable().optional().catch(null),
});

export function compareIndexedFiles(
  serverId: string,
  selection: PackSelection,
  input: CompareModpackRequest,
  signal: AbortSignal,
  assertCurrent: (signal: AbortSignal) => Promise<void>,
): Promise<ModpackComparison> {
  return withPackReview(serverId, signal, async (combined) => {
    const pair = await resolveComparisonArchives(selection, input, combined);
    checkLocation(pair.current, input.projectId, input.expectedVersion);
    checkLocation(pair.target, input.projectId, input.versionId);
    if (!input.checkLocalConfig)
      return review({ operation: 'compare', source: pair }, archiveReport, combined);

    // Keep the review slot through the disk read. The archives are
    // transferred only once, even if the operator checks local settings.
    const { configPlan, ...report } = await review(
      { operation: 'compare', source: pair, includeConfigPlan: true },
      comparisonWithPlan,
      combined,
    );
    await assertCurrent(combined);
    const localConfig =
      report.overrides && configPlan
        ? await checkLocalConfig(serverId, configPlan, combined)
        : null;
    await assertCurrent(combined);
    return { ...report, localConfig };
  });
}

/** Catalog-only inspection before a server exists. Never accept an archive URL. */
export function previewModpack(
  userId: string,
  projectId: string,
  input: PreviewModpackRequest,
  signal: AbortSignal,
): Promise<ModpackPreview> {
  // One preview per account shares the cap with comparisons and disk checks.
  return withPackReview('preview:' + userId, signal, async (combined) => {
    const { versionId, gameVersion, loader, size } = input;
    const archive = await resolveCurrentArchive(
      { projectRef: projectId, gameVersion, loader },
      { projectId, expectedVersion: versionId, gameVersion, loader, currentSize: size },
      combined,
    );
    checkLocation(archive, projectId, versionId);
    const contents = await review(
      { operation: 'preview', source: archive },
      modpackPreviewContentsSchema,
      combined,
    );
    return { projectId, versionId, gameVersion, loader, size, ...contents };
  });
}

// Keep the admission slot until the storage worker has also stopped. This
// bounds the number of simultaneous downloads, disk scans and in-memory plans.
export function withRequiredJars<T, U>(
  serverId: string,
  selection: PackSelection,
  input: CheckModpackFilesRequest,
  signal: AbortSignal,
  schema: z.ZodType<T>,
  inspect: (plan: T, signal: AbortSignal) => Promise<U>,
): Promise<U> {
  return withPackReview(serverId, signal, async (combined) => {
    const archive = await resolveCurrentArchive(selection, input, combined);
    checkLocation(archive, input.projectId, input.expectedVersion);
    const plan = await review(
      {
        operation: 'required-jars',
        source: archive,
        includeExtraJars: input.includeExtraJars === true,
      },
      schema,
      combined,
    );
    combined.throwIfAborted();
    return inspect(plan, combined);
  });
}

async function withPackReview<T>(
  key: string,
  signal: AbortSignal,
  run: (combined: AbortSignal) => Promise<T>,
) {
  // A comparison can transfer up to 512 MiB. Never queue a second review.
  if (active.has(key) || active.size >= 2)
    throw new PlatterError(
      'rate_limited',
      'A pack review is already in progress. Try again shortly.',
    );
  active.add(key);
  const budget = AbortSignal.timeout(TIMEOUT_MS);
  const combined = AbortSignal.any([signal, budget]);
  try {
    return await run(combined);
  } catch (error) {
    signal.throwIfAborted();
    if (budget.aborted) throw unavailable('Checking pack files took too long. Try again later.');
    if (error instanceof PlatterError) throw error;
    throw unavailable('Could not finish checking pack files. Try again later.');
  } finally {
    active.delete(key);
  }
}
