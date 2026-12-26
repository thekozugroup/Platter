import { StringDecoder } from 'node:string_decoder';
import { LIMITS, PlatterError } from '@platter/shared';
import type { DriverLogLine, LogBoot } from './driver.js';

type Channel = DriverLogLine['stream'];
const MAX_LINE = LIMITS.maxConsoleLineLength;
const HEADER_BYTES = 8;
const DECODE_BYTES = 16 * 1024;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})) /;

/**
 * A Docker stdcopy header carries the stream and a big-endian u32 length.
 * A frame can span many TCP packets. Retain only the header and a counter,
 * never reserve space based on a remote length or copy the previous packets.
 */
class DockerFrames {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private filled = 0;
  private remaining = 0;
  private channel: Channel = 'stdout';

  *push(chunk: Buffer): Generator<{ channel: Channel; payload: Buffer }> {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.remaining === 0) {
        const bytes = chunk.copy(
          this.header,
          this.filled,
          offset,
          offset + HEADER_BYTES - this.filled,
        );
        this.filled += bytes;
        offset += bytes;
        if (this.filled < HEADER_BYTES) return;
        this.filled = 0;
        const kind = this.header[0];
        if (kind !== 0 && kind !== 1 && kind !== 2) {
          throw new PlatterError('driver_error', 'Docker returned an unexpected output frame.');
        }
        this.channel = kind === 2 ? 'stderr' : 'stdout';
        this.remaining = this.header.readUInt32BE(4);
        if (this.remaining === 0 || offset === chunk.length) continue;
      }
      const bytes = Math.min(chunk.length - offset, this.remaining);
      const payload = chunk.subarray(offset, offset + bytes);
      offset += bytes;
      this.remaining -= bytes;
      yield { channel: this.channel, payload };
    }
  }

  finish(): void {
    if (this.filled || this.remaining)
      throw new PlatterError(
        'driver_error',
        'Docker closed the stream partway through an output frame.',
      );
  }
}

class TextChannel {
  private readonly utf8 = new StringDecoder('utf8');
  private partial = '';
  private timestamp: Date | undefined;
  private wrapped = false;

  private readonly startedAt: number;
  constructor(
    private readonly stream: Channel,
    private readonly boot?: LogBoot,
  ) {
    this.startedAt = boot ? Date.parse(boot.startedAt) : NaN;
  }

  *push(chunk: Buffer): Generator<DriverLogLine> {
    for (let offset = 0; offset < chunk.length; offset += DECODE_BYTES) {
      const text = this.utf8.write(chunk.subarray(offset, offset + DECODE_BYTES));
      let start = 0;
      for (;;) {
        const newline = text.indexOf('\n', start);
        if (newline < 0) break;
        yield* this.split(this.partial + text.slice(start, newline), true);
        start = newline + 1;
      }
      this.partial += text.slice(start);
      // A CR at the exact limit may be the first half of CRLF.
      if (this.partial.length > MAX_LINE + 1) yield* this.split(this.partial, false);
    }
  }

  *flush(): Generator<DriverLogLine> {
    const tail = this.partial + this.utf8.end();
    if (tail) yield* this.split(tail, true, false);
  }

  private *split(text: string, complete: boolean, terminated = true): Generator<DriverLogLine> {
    const stream = this.stream;
    let boot: LogBoot | undefined;
    let incomplete = !terminated;
    if (!this.timestamp) {
      // Date.parse also accepts plain numbers and English words. Only
      // Docker's complete RFC3339 prefix belongs to the transport.
      const match = TIMESTAMP.exec(text);
      const time = match ? Date.parse(match[1]!) : NaN;
      if (match && Number.isFinite(time)) {
        this.timestamp = new Date(time);
        // Fallback timestamps are useful for display only. Exclude even
        // the shared millisecond at a boot boundary (Docker tracks nanos).
        if (terminated && time > this.startedAt) boot = this.boot;
        text = text.slice(match[0].length);
      } else {
        this.timestamp = new Date();
        incomplete = true;
      }
    }
    const timestamp = this.timestamp;
    if (complete && text.endsWith('\r')) text = text.slice(0, -1);
    let start = 0;
    while (text.length - start > MAX_LINE) {
      if (!complete && text.length - start === MAX_LINE + 1 && text.endsWith('\r')) break;
      let end = start + MAX_LINE;
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      this.wrapped = true;
      yield { stream, content: text.slice(start, end), timestamp, wrapped: true };
      start = end;
    }
    this.partial = text.slice(start);
    if (complete) {
      const line: DriverLogLine = { stream, content: this.partial, timestamp };
      if (incomplete) line.incomplete = true;
      if (this.wrapped) line.wrapped = true;
      else if (boot) line.boot = boot;
      yield line;
      this.wrapped = false;
      this.partial = '';
      this.timestamp = undefined;
    }
  }
}

/** A TTY is raw stdout. Multiplexed stdout and stderr have independent UTF-8 state. */
export class LogDecoder {
  private readonly frames: DockerFrames | undefined;
  private readonly stdout: TextChannel;
  private readonly stderr: TextChannel;

  constructor(raw: boolean, boot?: LogBoot) {
    this.stdout = new TextChannel('stdout', boot);
    this.stderr = new TextChannel('stderr', boot);
    if (!raw) this.frames = new DockerFrames();
  }

  *push(chunk: Buffer): Generator<DriverLogLine> {
    if (!this.frames) return yield* this.stdout.push(chunk);
    for (const { channel, payload } of this.frames.push(chunk)) yield* this[channel].push(payload);
  }

  *flush(): Generator<DriverLogLine> {
    this.frames?.finish();
    yield* this.stdout.flush();
    yield* this.stderr.flush();
  }
}

// Internal commands such as du return short machine-readable output.
// Reject an oversized response instead of interpreting a truncated number.
const MAX_EXEC_BYTES = 1024 * 1024;

class CommandOutput {
  private data = Buffer.alloc(0);
  private length = 0;

  write(bytes: Buffer): void {
    const end = this.length + bytes.length;
    if (end > this.data.length) {
      const next = Buffer.alloc(
        Math.min(MAX_EXEC_BYTES, Math.max(4096, end, 2 * this.data.length)),
      );
      this.data.copy(next, 0, 0, this.length);
      this.data = next;
    }
    bytes.copy(this.data, this.length);
    this.length = end;
  }

  read(): string {
    return this.data
      .toString('utf8', 0, this.length)
      .replace(/\r\n/g, '\n')
      .replace(/[\r\n]$/, '');
  }
}

export async function collectExecOutput(stream: AsyncIterable<Buffer>) {
  const frames = new DockerFrames();
  const output = { stdout: new CommandOutput(), stderr: new CommandOutput() };
  let received = 0;
  for await (const chunk of stream) {
    // Count headers too, so an arbitrary number of tiny frames is bounded.
    received += chunk.length;
    if (received > MAX_EXEC_BYTES)
      throw new PlatterError('driver_error', 'The command returned too much output.');
    for (const { channel, payload } of frames.push(chunk)) output[channel].write(payload);
  }
  frames.finish();
  return { stdout: output.stdout.read(), stderr: output.stderr.read() };
}
