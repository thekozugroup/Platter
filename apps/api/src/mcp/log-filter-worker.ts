import { parentPort, workerData } from 'node:worker_threads';

export interface FilterJob {
  pattern: string;
  caseSensitive: boolean;
  lines: string[];
  /** In order, zero means pending, one misses and two matches. */
  progress: Uint8Array;
}

export type FilterReply = 'ready' | 'complete' | 'timeout' | { invalid: string };

if (!parentPort) throw new Error('A log filter requires a worker.');
const port = parentPort;
const { pattern, caseSensitive, lines, progress } = workerData as FilterJob;
const send = (reply: FilterReply): void => port.postMessage(reply);

// Compile only after the API has armed its independent timer. performance.now()
// shares the process time origin across threads. Discard a line finishing late.
port.once('message', (deadline: number) => {
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, caseSensitive ? '' : 'i');
  } catch (error) {
    if (error instanceof SyntaxError) return send({ invalid: error.message });
    throw error;
  }
  if (performance.now() >= deadline) return send('timeout');
  for (const [index, line] of lines.entries()) {
    const match = expression.test(line);
    if (performance.now() >= deadline) return send('timeout');
    Atomics.store(progress, index, match ? 2 : 1);
  }
  send('complete');
});
send('ready');
