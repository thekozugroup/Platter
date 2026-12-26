import { Worker } from 'node:worker_threads';
import { LIMITS, PlatterError } from '@platter/shared';
import { badRequest, invalidState } from '../lib/errors.js';
import type { FilterJob, FilterReply } from './log-filter-worker.js';

export const LOG_LINES = 500;
export const FILTER_PATTERN = 200;
const MAX_WORKERS = 2;
const FILTER_BUDGET_MS = 250;
const STARTUP_MS = 5000;
let active = 0;

function unavailable(): PlatterError {
  return new PlatterError(
    'service_unavailable',
    'Log filtering is unavailable. Try again shortly.',
  );
}

/**
 * A single RegExp.test can outlast the entire budget. A separate thread lets the
 * API terminate even that call. Never queue log windows or release a worker slot
 * before exit. Share only one status byte per line to recover a completed prefix.
 */
export async function filterLogs(
  entries: readonly { content: string }[],
  pattern: string,
  caseSensitive: boolean,
  signal: AbortSignal,
): Promise<{ indices: number[]; scanned: number; gaveUp: boolean }> {
  const cancelled = () => invalidState('Log filtering was cancelled.');
  if (signal.aborted) throw cancelled();
  if (active >= MAX_WORKERS) {
    throw new PlatterError('rate_limited', 'Log filtering is busy. Try again shortly.');
  }
  if (
    pattern.length > FILTER_PATTERN ||
    entries.length > LOG_LINES ||
    // toLogEntries can append a single ellipsis to a truncated line.
    entries.some((entry) => entry.content.length > LIMITS.maxConsoleLineLength + 1)
  ) {
    throw badRequest('The filter exceeds the log search limits.');
  }

  const progress = new Uint8Array(new SharedArrayBuffer(entries.length));
  const job: FilterJob = {
    pattern,
    caseSensitive,
    lines: entries.map((entry) => entry.content),
    progress,
  };
  const source = import.meta.url.endsWith('.ts');
  const file = new URL(
    source ? './log-filter-worker.ts' : './log-filter-worker.js',
    import.meta.url,
  );
  let worker: Worker;
  try {
    worker = new Worker(file, {
      workerData: job,
      env: {},
      execArgv: source ? ['--experimental-strip-types'] : [],
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
  } catch {
    throw unavailable();
  }
  active++;
  worker.once('exit', () => {
    active--;
  });
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  let gaveUp: boolean;
  try {
    gaveUp = await new Promise<boolean>((resolve, reject) => {
      abort = () => reject(cancelled());
      signal.addEventListener('abort', abort, { once: true });
      worker.once('error', () => reject(unavailable()));
      worker.once('exit', () => reject(unavailable()));
      timer = setTimeout(() => reject(unavailable()), STARTUP_MS);
      worker.on('message', (message: FilterReply) => {
        if (message === 'ready') {
          clearTimeout(timer);
          timer = setTimeout(() => resolve(true), FILTER_BUDGET_MS);
          worker.postMessage(performance.now() + FILTER_BUDGET_MS);
        } else if (typeof message === 'object') {
          reject(badRequest(`That is not a valid regular expression: ${message.invalid}`));
        } else {
          resolve(message === 'timeout');
        }
      });
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    worker.removeAllListeners('message');
    await worker.terminate();
  }
  const indices: number[] = [];
  let scanned = 0;
  for (const [index, status] of progress.entries()) {
    if (!status) break;
    scanned++;
    if (status === 2) indices.push(index);
  }
  return { indices, scanned, gaveUp };
}
