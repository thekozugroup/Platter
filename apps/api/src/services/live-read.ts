// An abandoned caller must stop waiting even for non-cancellable work
// (for example, a shared storage walk). Worker pools still own the original
// operation until its actual I/O finishes.
function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export async function measured<T>(work: Promise<T>, signal: AbortSignal) {
  try {
    return await waitFor(work, signal);
  } catch {
    return null;
  }
}

// One in-flight snapshot per driver and process identity. Each reader
// may leave independently. Never serve a completed snapshot from cache.
export function sharedSnapshot<T>(windowMs: number) {
  type Flight = { controller: AbortController; readers: number; result: Promise<T> };
  const pending = new WeakMap<object, Map<string, Flight>>();
  return async (
    driver: object,
    identity: string,
    client: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    client?.throwIfAborted();
    const requests = pending.get(driver) ?? new Map<string, Flight>();
    pending.set(driver, requests);
    let job = requests.get(identity);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), windowMs);
      deadline.unref();
      const result = read(controller.signal).finally(() => {
        clearTimeout(deadline);
        if (requests.get(identity)?.controller === controller) requests.delete(identity);
      });
      job = { controller, result, readers: 0 };
      requests.set(identity, job);
    }
    job.readers++;
    try {
      return await (client ? waitFor(job.result, client) : job.result);
    } finally {
      if (--job.readers === 0 && requests.get(identity) === job) job.controller.abort();
    }
  };
}

// Continue at the first unvisited server on the next pass. Slow nodes
// must not permanently starve the same games at the end of the list.
// Individual server queries leave the fleet cursor untouched.
export function measurementPass(concurrency: number) {
  const cursor = new WeakMap<object, number>();
  return async <T>(
    driver: object,
    servers: readonly T[],
    signal: AbortSignal,
    sample: (server: T) => Promise<void>,
  ) => {
    const start = cursor.get(driver) ?? 0;
    let next = 0;
    async function worker() {
      while (!signal.aborted && next < servers.length) {
        const index = (start + next++) % servers.length;
        if (servers.length > concurrency) cursor.set(driver, index + 1);
        await sample(servers[index]!);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, servers.length) }, worker));
  };
}
