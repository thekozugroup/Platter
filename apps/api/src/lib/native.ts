import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { modpackCheckProblemSchema, PlatterError } from '@platter/shared';
import { z } from 'zod';

type Worker = 'platter-diagnostics' | 'platter-modpacks' | 'platter-query' | 'platter-storage';
const workerFailure = z.object({
  ok: z.literal(false),
  code: z.enum([
    'bad_request',
    'already_exists',
    'payload_too_large',
    'not_found',
    'conflict',
    'service_unavailable',
    'insufficient_resources',
    'internal_error',
  ]),
  message: z.string().min(1).max(512),
  packCheck: modpackCheckProblemSchema.optional(),
  incompatibleArchive: z.enum(['single', 'current', 'target']).optional(),
});

/**
 * One job per process keeps untrusted registry responses out of the JS heap.
 * The executable path and arguments never come from a request. Workers receive
 * neither the server environment (which includes JWT_SECRET) nor a shell.
 */
export async function runNative<T>(
  worker: Worker,
  input: readonly (string | Buffer)[],
  schema: z.ZodType<T>,
  options: { timeoutMs: number; signal?: AbortSignal; maxBuffer?: number },
): Promise<T> {
  const executable = nativeExecutable(worker);
  const output = await new Promise<string>((resolve, reject) => {
    const { signal } = options;
    signal?.throwIfAborted();
    let inputError: Error | undefined;
    const child = execFile(
      executable,
      [],
      {
        env: {},
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout) => {
        signal?.removeEventListener('abort', cancelRead);
        if (signal?.aborted) reject(signal.reason);
        else if (error || inputError) reject(nativeUnavailable(error ?? inputError));
        else resolve(stdout);
      },
    );
    // Only read-only calls supply a signal. Passing it to execFile lets Node
    // reject on AbortError before the process closes, leaving an inspection
    // alive after its slot is reused. Stop it explicitly and await completion.
    function cancelRead() {
      child.kill('SIGKILL');
    }
    signal?.addEventListener('abort', cancelRead, { once: true });
    if (signal?.aborted) cancelRead();
    // A failed spawn or a worker that exits early can close stdin during a
    // write. execFile reports the exit separately, outside this stream.
    // Record rather than settle here. A restore must hold the lifecycle lock
    // until the child exits, even if it closed stdin before the write landed.
    child.stdin?.on('error', (error) => {
      inputError = error;
    });
    for (const part of input) child.stdin?.write(part);
    child.stdin?.end();
  });

  return nativeResult(output, schema);
}

export function nativeExecutable(worker: Worker) {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  return fileURLToPath(new URL(`../../../../target/release/${worker}${suffix}`, import.meta.url));
}

export function nativeUnavailable(cause?: unknown) {
  return new PlatterError(
    'service_unavailable',
    'Platter could not run the native worker. Check the installation and try again.',
    { retryable: false, cause },
  );
}

export function nativeResult<T>(output: string, schema: z.ZodType<T>): T {
  let result: unknown;
  try {
    result = JSON.parse(output);
  } catch {
    throw nativeUnavailable();
  }
  const envelope = z
    .discriminatedUnion('ok', [z.object({ ok: z.literal(true), data: schema }), workerFailure])
    .safeParse(result);
  if (!envelope.success) throw nativeUnavailable();
  if (!envelope.data.ok) {
    const { code, message, packCheck, incompatibleArchive } = envelope.data;
    if (code === 'service_unavailable' && packCheck)
      throw new PlatterError(code, message, {
        details: {
          packCheck: [packCheck],
          ...(packCheck === 'index' &&
            incompatibleArchive && {
              incompatibleArchive: [incompatibleArchive],
            }),
        },
        retryable: packCheck === 'scratch' || packCheck === 'integrity',
      });
    throw new PlatterError(code, message);
  }
  return envelope.data.data;
}
