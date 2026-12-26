import { formatMegabytes } from './format.js';

/**
 * The default Java heap leaves room for thread stacks, direct buffers,
 * metaspace and garbage collection within the container's memory limit.
 * Keep the operator's preview and the game container in sync.
 */
const NON_HEAP_RESERVE_RATIO = 0.2;
const MIN_NON_HEAP_RESERVE_MB = 512;
const MAX_NON_HEAP_RESERVE_MB = 2048;
const MIN_HEAP_MB = 512;

export function jvmHeapMb(containerMemoryMb: number): number {
  const proportional = Math.ceil(containerMemoryMb * NON_HEAP_RESERVE_RATIO);
  const reserve = Math.min(
    MAX_NON_HEAP_RESERVE_MB,
    Math.max(MIN_NON_HEAP_RESERVE_MB, proportional),
  );
  return Math.max(MIN_HEAP_MB, containerMemoryMb - reserve);
}

/**
 * The image passes MEMORY directly to -Xms and -Xmx. A unitless value
 * means bytes, including on an existing server that deliberately uses it.
 * Recheck the size on a limit change without rewriting a legacy override.
 */
export function minecraftHeapProblem(
  value: string | undefined,
  memoryMb?: number,
  previous?: { value: string | undefined; memoryMb: number },
): string | null {
  if (!value) return null;
  const unchanged = value === previous?.value;
  if (unchanged && memoryMb === previous.memoryMb) return null;

  const match = /^(\d{1,15})([KMG])$/i.exec(value);
  let bytes: number;
  if (match) {
    const unit = match[2]!.toUpperCase();
    bytes = Number(match[1]) * (unit === 'K' ? 1024 : unit === 'M' ? 1024 ** 2 : 1024 ** 3);
  } else if (unchanged && /^\d{1,16}$/.test(value)) {
    bytes = Number(value);
  } else {
    return 'Enter a whole number with K, M or G, such as 768M, or leave the Java heap blank for automatic sizing.';
  }
  if (!unchanged && bytes <= 2 * 1024 ** 2)
    return 'The Java heap must be larger than 2 MiB. Leave it blank for automatic sizing.';
  if (memoryMb !== undefined && bytes >= memoryMb * 1024 ** 2) {
    const limit = memoryMb % 1024 ? memoryMb + ' MB' : formatMegabytes(memoryMb);
    return `Keep the Java heap below the ${limit} limit. Reduce the override or raise the memory limit.`;
  }
  if (!Number.isSafeInteger(bytes)) return 'That Java heap is too large. Choose a smaller value.';
  return null;
}
