import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { LIMITS, PlatterError } from '@platter/shared';
import { z } from 'zod';
import { nativeExecutable, nativeResult, nativeUnavailable, runNative } from './native.js';
import { workerPool } from './worker-pool.js';

// Keep interactive transfers separate from backups and the small writes needed
// to start a game. Slow clients must never consume all of those slots.
const reads = workerPool(8, 32, 'Too many file downloads are pending.');
// Keep manifests and launch settings independent of interactive transfers.
const internalReads = workerPool(4, 16, 'Too many server files are being checked.');
const jars = workerPool(4, 12, 'Too many mods are being saved.');
const uploads = workerPool(4, 12, 'Too many uploads are pending.');
const configs = workerPool(2, 32, 'Too many server configurations are pending.');
const MAX_HEADER = 16 * 1024;
const MAX_FRAME = 1024 * 1024;
const IDLE_MS = 120_000;
const COMMIT_MS = 300_000;
const readSchema = z.object({
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  sizeBytes: z.number().int().nonnegative().safe(),
  bytes: z.number().int().nonnegative().safe(),
});
export const writtenSchema = z.object({
  sizeBytes: z.number().int().nonnegative().safe(),
  mode: z.string().regex(/^[0-7]{4}$/),
  modifiedMs: z.number().int().min(0).max(8_640_000_000_000_000),
  text: z.boolean(),
  sha512: z
    .string()
    .regex(/^[0-9a-f]{128}$/)
    .optional(),
  sha1: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  warning: z.string().min(1).max(512).optional(),
});

function start(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const child = spawn(nativeExecutable('platter-storage'), [], {
    env: {},
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  let closed = false;
  let failed = false;
  let sealed = false;
  let reap: NodeJS.Timeout | undefined;
  let acknowledgement: NodeJS.Timeout | undefined;
  const idle = setTimeout(stop, IDLE_MS).unref();
  function stop() {
    if (closed || reap) return;
    failed = true;
    // EOF without a commit marker lets an interrupted upload discard its
    // private temporary file. A download notices the broken output pipe.
    child.stdin.destroy();
    child.stdout.destroy();
    reap = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }
  const done = new Promise<boolean>((resolve) => {
    child.once('error', () => {
      failed = true;
    });
    // A worker may refuse an existing destination before consuming any frames.
    // Its structured response is more useful than a secondary broken pipe.
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      closed = true;
      clearTimeout(idle);
      clearTimeout(reap);
      clearTimeout(acknowledgement);
      signal?.removeEventListener('abort', stop);
      resolve(code === 0 && !failed);
    });
  });
  signal?.addEventListener('abort', stop, { once: true });
  return {
    child,
    done,
    stop,
    // The final frame authorizes publication. After this point an abort
    // cannot safely distinguish a failed write from a successful rename.
    // Wait for the result so a mod installer can also commit its manifest.
    seal() {
      signal?.throwIfAborted();
      if (failed || closed) throw nativeUnavailable();
      sealed = true;
      clearTimeout(idle);
      // Slow disks have their own deadline. A stalled worker is always
      // treated as unconfirmed and must exit before the guard is released.
      acknowledgement = setTimeout(stop, COMMIT_MS).unref();
      signal?.removeEventListener('abort', stop);
    },
    get sealed() {
      return sealed;
    },
    progress() {
      if (!closed && !reap && !sealed) idle.refresh();
    },
  };
}

type Job = ReturnType<typeof start>;

// Only readbackup can preface the result with progress records. Pipes
// can split a line or deliver several lines and binary data together.
async function header<T>(
  chunks: AsyncIterator<Buffer>,
  schema: z.ZodType<T>,
  onCheck?: (checked: number) => void,
) {
  const parts: Buffer[] = [];
  let size = 0;
  for (;;) {
    const result = await chunks.next();
    if (result.done) throw nativeUnavailable();
    let chunk = result.value;
    for (;;) {
      const newline = chunk.indexOf(10);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      size += part.length;
      if (size > MAX_HEADER) throw nativeUnavailable();
      parts.push(part);
      if (newline < 0) break;
      const line = Buffer.concat(parts, size).toString('utf8');
      chunk = chunk.subarray(newline + 1);
      const marker = onCheck && /^\{"checking":([1-9][0-9]{0,15})\}$/.exec(line);
      if (!marker) return { data: nativeResult(line, schema), rest: chunk };
      onCheck(Number(marker[1]));
      size = 0;
      parts.length = 0;
    }
  }
}

export type BackupProgress = (checked: number, total: number | null) => void;

/** Only the protocol header crosses the JSON parser. The caller owns the
 * returned stream and must consume or destroy it, including on disconnect. */
export async function readNativeFile(
  root: string,
  path: string,
  maxBytes: number | null,
  signal?: AbortSignal,
  purpose:
    | 'download'
    | 'internal'
    | 'editor'
    | { checksum: string; sizeBytes: number | null; onCheck?: BackupProgress } = 'download',
) {
  const release = await (purpose === 'internal' ? internalReads : reads).acquire(signal);
  let job: Job;
  try {
    job = start(signal);
  } catch (error) {
    release();
    throw error;
  }
  void job.done.then(release);
  const { child, done, stop, progress } = job;
  try {
    const editor = purpose === 'editor';
    const request =
      typeof purpose === 'object'
        ? { op: 'readbackup', root, path, checksum: purpose.checksum, sizeBytes: purpose.sizeBytes }
        : { op: editor ? 'editor' : 'read', root, path, maxBytes };
    child.stdin.end(JSON.stringify(request) + '\n');
    const chunks: AsyncIterableIterator<Buffer> = child.stdout[Symbol.asyncIterator]();
    let checked = 0;
    const backup = typeof purpose === 'object' ? purpose : undefined;
    backup?.onCheck?.(0, backup.sizeBytes);
    const { data, rest } = await header(
      chunks,
      readSchema,
      backup &&
        ((count) => {
          if (
            !Number.isSafeInteger(count) ||
            count <= checked ||
            (backup.sizeBytes !== null && count > backup.sizeBytes)
          )
            throw nativeUnavailable();
          checked = count;
          progress();
          backup.onCheck?.(count, backup.sizeBytes);
        }),
    );
    if (checked > data.bytes || (backup && data.sha256 !== backup.checksum.toLowerCase()))
      throw nativeUnavailable();
    progress();
    const expected = Math.min(maxBytes ?? data.sizeBytes, data.sizeBytes);
    if (
      editor
        ? data.bytes > expected || (data.sha256 && data.bytes !== data.sizeBytes)
        : data.bytes !== expected
    )
      throw nativeUnavailable();
    signal?.throwIfAborted();

    async function* body() {
      // Any byte expands to at most one JSON Unicode escape, plus surrounding quotes.
      const bound = editor ? 6 * data.bytes + 2 : data.bytes;
      let left = bound;
      try {
        if (rest.length > left) throw nativeUnavailable();
        if (rest.length) {
          left -= rest.length;
          yield rest;
        }
        for await (const chunk of chunks) {
          progress();
          if (chunk.length > left) throw nativeUnavailable();
          left -= chunk.length;
          yield chunk;
        }
        // A log may shrink during a preview. Downloads promised Content-Length
        // and must fail rather than return a successful partial file.
        if (!(await done) || (maxBytes === null && left)) throw nativeUnavailable();
        if (editor && bound - left < data.bytes + 2) throw nativeUnavailable();
      } finally {
        stop();
      }
    }

    const stream = Readable.from(body(), { objectMode: false });
    // An unopened generator has no finally block to run on destroy().
    stream.once('close', stop);
    return { ...data, stream };
  } catch (error) {
    stop();
    await done;
    signal?.throwIfAborted();
    throw error instanceof PlatterError ? error : nativeUnavailable(error);
  }
}

/** A lost acknowledgement is not evidence that publication failed. Callers
 * updating a second file must reconcile both before attempting compensation. */
export class UnconfirmedWrite extends PlatterError {
  constructor(relative: string, cause?: unknown) {
    super(
      'service_unavailable',
      'Could not confirm the write to ' + relative + '. Check the file before trying again.',
      { retryable: false, cause },
    );
  }
}

export type Upload = Readable & { truncated?: boolean };
interface JarFingerprint {
  sizeBytes: number;
  sha512: string | null;
  sha1: string | null;
}

const checks = workerPool(2, 8, 'Too many JAR checks are pending. Try again shortly.');
const resultSchema = z.discriminatedUnion('verified', [
  z.object({ verified: z.literal(true) }).strict(),
  z.object({ verified: z.literal(false), index: z.number().int().nonnegative() }).strict(),
]);

export function verifyNativeJars(
  root: string,
  files: readonly { path: string; expected: JarFingerprint }[],
  signal?: AbortSignal,
) {
  return checks(
    () =>
      runNative(
        'platter-storage',
        [JSON.stringify({ op: 'verifyjar', root, entries: files })],
        resultSchema,
        { timeoutMs: 120_000, signal },
      ),
    signal,
  );
}

const copiedSchema = z.discriminatedUnion('copied', [
  z.strictObject({ copied: z.literal(false) }),
  z.strictObject({
    copied: z.literal(true),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(256 * 1024 * 1024),
    warning: z.string().min(1).max(512).optional(),
  }),
]);

// Use one JAR slot, without tying up an internal reader or sending the
// previous artifact through the API as a download and re-upload.
export async function copyNativeJar(job: {
  root: string;
  journal: string;
  path: string;
  restore: boolean;
  expected: JarFingerprint;
  previous?: JarFingerprint;
}) {
  const result = await jars(() =>
    runNative('platter-storage', [JSON.stringify({ op: 'copyjar', ...job })], copiedSchema, {
      timeoutMs: COMMIT_MS,
      maxBuffer: MAX_HEADER,
    }),
  );
  if (
    result.copied
      ? job.expected.sizeBytes !== 0 && result.sizeBytes !== job.expected.sizeBytes
      : job.restore
  )
    throw nativeUnavailable();
  return result;
}

interface Destination {
  root: string;
  path: string;
  createOnly: boolean;
  blueprint?: boolean;
  ifSha256?: string;
  jar?: { expected: JarFingerprint; previous?: JarFingerprint };
}

async function publish(job: Job, source: Upload, target: Destination, signal?: AbortSignal) {
  const { child, stop, done, progress } = job;
  // Isolate the multipart source from downstream teardown. On early refusal
  // Fastify still needs the rest of the part to drain before it can reply.
  const input = new PassThrough({ objectMode: source.readableObjectMode });
  let sourceError: unknown;
  function interrupted(error?: Error) {
    if (source.readableEnded && !error) return;
    sourceError ??=
      error instanceof PlatterError
        ? error
        : new PlatterError('bad_request', 'The file upload was interrupted.', { cause: error });
    input.destroy(error);
  }
  source.once('error', interrupted);
  source.once('close', interrupted);
  async function* frames(bytes: AsyncIterable<Buffer | string>) {
    yield Buffer.from(
      JSON.stringify({
        op: 'write',
        ...target,
        blueprint: target.blueprint ?? false,
        maxBytes: LIMITS.maxUploadBytes,
      }) + '\n',
    );
    for await (const value of bytes) {
      const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
      for (let offset = 0; offset < data.length; offset += MAX_FRAME) {
        progress();
        const frame = data.subarray(offset, offset + MAX_FRAME);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(frame.length);
        yield length;
        yield frame;
      }
    }
    if (source.truncated) {
      sourceError = new PlatterError(
        'payload_too_large',
        'That file is larger than the upload limit.',
      );
      throw sourceError;
    }
    job.seal();
    yield Buffer.alloc(4);
  }
  const sent = pipeline(input, frames, child.stdin).then(
    () => true,
    () => false,
  );
  source.pipe(input);
  if (source.errored || (source.destroyed && !source.readableEnded))
    interrupted(source.errored ?? undefined);
  try {
    const chunks: AsyncIterator<Buffer> = child.stdout[Symbol.asyncIterator]();
    const { data, rest } = await header(chunks, writtenSchema);
    if (rest.length || !(await chunks.next()).done || !(await done) || !(await sent))
      throw nativeUnavailable();
    return data;
  } catch (error) {
    if (!job.sealed) signal?.throwIfAborted();
    if (job.sealed && (!(error instanceof PlatterError) || error.code === 'service_unavailable')) {
      throw new UnconfirmedWrite(target.path, error);
    }
    if (sourceError) throw sourceError;
    throw error instanceof PlatterError ? error : nativeUnavailable(error);
  } finally {
    source.unpipe(input);
    source.off('error', interrupted);
    source.off('close', interrupted);
    input.destroy();
    stop();
    // Keep the data-edit guard until this process can no longer publish.
    await Promise.all([sent, done]);
  }
}

export function writeNativeFile(
  target: Destination,
  content: string | Upload,
  signal?: AbortSignal,
) {
  const pool = target.jar ? jars : target.blueprint ? configs : uploads;
  return pool(async () => {
    const source = typeof content === 'string' ? Readable.from([Buffer.from(content)]) : content;
    return publish(start(signal), source, target, signal);
  }, signal);
}
