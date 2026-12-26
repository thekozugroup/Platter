import { PlatterError } from '@platter/shared';
import { z } from 'zod';
import { runNative } from './native.js';

const statsSchema = z.object({
  warning: z.string().min(1).max(512).optional(),
  bytes: z.number().int().nonnegative().safe(),
  entries: z.number().int().nonnegative().safe(),
});

export interface RestoreInput {
  root: string;
  archive: string;
  checksum: string;
  truncate: boolean;
  maxBytes: number;
}

/** No client abort or hard timeout across the atomic swap. Always wait for exit. */
export async function restoreServerFiles(input: RestoreInput) {
  try {
    return await runNative(
      'platter-storage',
      [JSON.stringify({ op: 'restore', ...input })],
      statsSchema,
      { timeoutMs: 0 },
    );
  } finally {
    invalidateDiskUsage(input.root);
  }
}

async function walk(root: string): Promise<number> {
  const result = await runNative(
    'platter-storage',
    [JSON.stringify({ op: 'usage', root })],
    statsSchema,
    { timeoutMs: 60_000 },
  );
  return result.bytes;
}

const MAX_SCANS = 2;
const MAX_CACHED = 256;
const TTL_MS = 10_000;
const sizes = new Map<string, { bytes: number; at: number }>();
const inFlight = new Map<string, Promise<number>>();
const queue: (() => void)[] = [];
let scans = 0;

export function invalidateDiskUsage(root: string): void {
  sizes.delete(root);
  inFlight.delete(root);
}

/**
 * Console polling, metrics and node summaries often ask about the same world
 * concurrently. Share one walk and cap competing I/O across different roots.
 * A stale walk invalidated by a restore cannot repopulate the cache.
 */
export async function measureDiskUsage(root: string): Promise<number> {
  const cached = sizes.get(root);
  if (cached && performance.now() - cached.at < TTL_MS) return cached.bytes;
  const pending = inFlight.get(root);
  if (pending) return pending;
  if (queue.length >= MAX_CACHED)
    throw new PlatterError('rate_limited', 'Too many disk measurements are pending.');
  const job = (async () => {
    if (scans < MAX_SCANS) scans++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await walk(root);
    } finally {
      const next = queue.shift();
      if (next) next();
      else scans--;
    }
  })();
  inFlight.set(root, job);
  try {
    const bytes = await job;
    if (inFlight.get(root) === job) {
      sizes.delete(root);
      const first = sizes.keys().next();
      if (sizes.size >= MAX_CACHED && !first.done) sizes.delete(first.value);
      sizes.set(root, { bytes, at: performance.now() });
    }
    return bytes;
  } finally {
    if (inFlight.get(root) === job) inFlight.delete(root);
  }
}
