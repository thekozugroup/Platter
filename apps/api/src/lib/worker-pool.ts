import { PlatterError } from '@platter/shared';

type Release = () => void;

/** Keep active I/O and queued jobs bounded. An uncontended slot is granted
 * synchronously so the operation can claim its resources before yielding. */
export function workerPool(limit: number, backlog: number, message: string) {
  const waiting: (() => void)[] = [];
  let active = 0;

  function lease(): Release {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = waiting.shift();
      if (next) next();
      else active--;
    };
  }

  function acquire(signal?: AbortSignal): Release | Promise<Release> {
    signal?.throwIfAborted();
    if (active < limit) {
      active++;
      return lease();
    }
    if (waiting.length >= backlog)
      throw new PlatterError('rate_limited', message, { retryable: true });
    return new Promise<Release>((resolve, reject) => {
      function resume() {
        signal?.removeEventListener('abort', cancel);
        resolve(lease());
      }
      function cancel() {
        const index = waiting.indexOf(resume);
        if (index >= 0) waiting.splice(index, 1);
        reject(new DOMException('Request cancelled', 'AbortError'));
      }
      waiting.push(resume);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  async function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const slot = acquire(signal);
    const release = typeof slot === 'function' ? slot : await slot;
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      release();
    }
  }

  // Streams outlive the promise returning their headers. Keep their slot
  // until the worker exits, even if the client abandons the response.
  return Object.assign(run, { acquire });
}
