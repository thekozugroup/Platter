import { withTimeout } from '../lib/async.js';
import { workerPool } from '../lib/worker-pool.js';
import type { OrchestrationDriver } from '../orchestration/driver.js';
import { measurementPass, measured } from './live-read.js';

// Bound live requests across readers in addition to storage's per-walk limits.
const sampleDisks = measurementPass(4);
const disks = workerPool(8, 32, 'Disk measurements are busy.');

// A slower shared scan can still populate the cache for the next poll.
export async function liveDiskUsage(
  driver: Pick<OrchestrationDriver, 'diskUsage'>,
  servers: readonly { id: string }[],
  client?: AbortSignal,
): Promise<{ bytes: number; available: boolean }> {
  let bytes = 0;
  let measuredCount = 0;
  const controller = new AbortController();
  const signal = client ? AbortSignal.any([client, controller.signal]) : controller.signal;
  const work = sampleDisks(driver, servers, signal, async ({ id }) => {
    try {
      const reading = await disks(() => driver.diskUsage(id, signal), signal);
      if (signal.aborted) return;
      bytes += reading;
      measuredCount++;
    } catch {
      // An incomplete subtotal must never be presented as a full reading.
    }
  });
  try {
    await withTimeout(measured(work, signal), 4000, 'Disk measurements are still pending.');
  } catch {
    controller.abort();
  }
  return { bytes, available: measuredCount === servers.length };
}
