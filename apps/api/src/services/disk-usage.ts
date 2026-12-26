import { withTimeout } from '../lib/async.js';
import type { OrchestrationDriver } from '../orchestration/driver.js';

// Local walks share a bounded queue in storage.ts. Limit Docker inspections and
// remote du calls too, including when the collector samples a large fleet.
export async function forEachDisk<T>(
  servers: readonly T[],
  sample: (server: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const pending = servers.values();
  async function worker() {
    while (!signal?.aborted) {
      const next = pending.next();
      if (next.done) return;
      await sample(next.value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, servers.length) }, worker));
}

// A live snapshot should finish before the next five-second console tick.
// A slower local scan can still populate the worker cache for the next poll.
export async function liveDiskUsage(
  driver: Pick<OrchestrationDriver, 'diskUsage'>,
  servers: readonly { id: string }[],
): Promise<{ bytes: number; available: boolean }> {
  let bytes = 0;
  let measured = 0;
  const controller = new AbortController();
  const work = forEachDisk(
    servers,
    async ({ id }) => {
      try {
        const reading = await driver.diskUsage(id, controller.signal);
        if (controller.signal.aborted) return;
        bytes += reading;
        measured++;
      } catch {
        // An incomplete subtotal must never be presented as the full reading.
      }
    },
    controller.signal,
  );
  try {
    await withTimeout(work, 4_000, 'Disk measurements are still pending.');
  } catch {
    controller.abort();
  }
  return { bytes, available: measured === servers.length };
}
