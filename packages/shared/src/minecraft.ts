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
