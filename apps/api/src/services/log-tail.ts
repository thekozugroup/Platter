import type { DriverLogLine } from '../orchestration/driver.js';

// Docker applies tail before Platter wraps output into 2,000-character
// console rows. One Docker record can therefore produce many rows. Keep
// the newest rows, with a separate bound on the work to find that suffix.
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 4096;

export class LogTail {
  private readonly ring: DriverLogLine[];
  private seen = 0;
  private complete = 0;
  private bytes = 0;
  private readonly deadline: number;
  limited = false;

  constructor(
    private readonly limit: number,
    timeoutMs: number,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new RangeError('Invalid log window.');
    this.ring = new Array(limit);
    this.deadline = performance.now() + timeoutMs;
  }

  /** False closes the iterator. Even a synchronously buffered response
   * must respect the deadline if the event loop hasn't run its timer. */
  push(row: DriverLogLine): boolean {
    this.bytes += Buffer.byteLength(row.content);
    if (this.bytes > MAX_BYTES || performance.now() >= this.deadline) {
      this.limited = true;
      return false;
    }
    this.ring[this.seen++ % this.limit] = row;
    // At least this many complete records have been read. Wrapped rows
    // cannot tell us how many original Docker records they represent.
    if (!row.wrapped && ++this.complete >= this.limit) return false;
    if (this.seen >= MAX_ROWS) this.limited = true;
    return !this.limited;
  }

  get full() {
    return this.seen >= this.limit;
  }

  get dropped() {
    return this.seen > this.limit;
  }

  lines() {
    if (!this.full) return this.ring.slice(0, this.seen);
    const start = this.seen % this.limit;
    return this.ring.slice(start).concat(this.ring.slice(0, start));
  }
}
