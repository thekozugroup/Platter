import { randomUUID } from 'node:crypto';
import { LIMITS } from '@platter/shared';
import type { BlueprintSignals, LogLine, ServerStatus } from '@platter/shared';
import { sleep } from '../lib/async.js';
import type { OrchestrationDriver, LogBoot } from './driver.js';

/**
 * The in-memory console for one server: a bounded scrollback ring plus a fan-out point
 * for everyone watching it.
 *
 * The fan-out is the reason this exists. A console page, a second browser tab and the
 * crash supervisor all want the same output, but the driver stream is expensive — every
 * open `docker logs --follow` holds a connection to the daemon and a reader on the
 * container's log driver. So exactly one driver stream exists per server no matter how
 * many watchers there are, and it is torn down by reference counting the moment the last
 * one leaves.
 */

const CAPACITY = LIMITS.consoleScrollback;
const MAX_LINE = LIMITS.maxConsoleLineLength;
const HISTORY_TIMEOUT_MS = 10_000;

function boundedContent(content: string): string {
  const text = content.endsWith('\r') ? content.slice(0, -1) : content;
  if (text.length <= MAX_LINE) return text;
  let end = MAX_LINE - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end) + '…';
}

// Docker timestamps have nanosecond precision. At the millisecond shared
// by history and the live stream, discount only copies already in the ring.
function overlapAt(rows: readonly LogLine[], cursor: string) {
  const copies = new Map<string, number>();
  for (const row of rows) {
    if (row.stream === 'system' || row.timestamp !== cursor) continue;
    const key = row.stream + '\0' + row.content;
    copies.set(key, (copies.get(key) ?? 0) + 1);
  }
  return (stream: LogStream, content: string): boolean => {
    if (!copies.size) return false;
    const key = stream + '\0' + content;
    const count = copies.get(key);
    if (!count) return false;
    if (count === 1) copies.delete(key);
    else copies.set(key, count - 1);
    return true;
  };
}

/**
 * How long to wait before reopening a stream that ended by itself, and how many times.
 *
 * A follow stream is not supposed to end while the container runs, but it does: the daemon
 * restarts, the container is recreated under Platter, the log file rotates. When it did,
 * nothing reopened it — the hub kept its subscribers, kept reporting `attached: false`,
 * and never produced another line. The server was still running and still writing; Platter
 * had simply stopped listening, with nothing on screen to say so.
 *
 * Bounded, because the other reason a stream ends immediately is that the container is
 * gone, and retrying that forever is a loop against the daemon.
 */
const REOPEN_DELAYS_MS = [1_000, 2_000, 5_000, 10_000] as const;

export type LogStream = LogLine['stream'];

/**
 * Everything a watcher can be told about a server, as one union rather than an event
 * emitter: a console socket has to handle all of these anyway, and a single callback
 * cannot silently miss one the way a forgotten `.on()` can.
 */
export type LogHubEvent =
  | { type: 'line'; line: LogLine; wrapped?: true; boot?: LogBoot }
  | { type: 'status'; status: ServerStatus; exitCode: number | null }
  /** The blueprint's ready pattern matched — the game finished booting. */
  | { type: 'ready'; line: LogLine; boot?: LogBoot }
  /** The blueprint's crash pattern matched. Not the same as the container exiting. */
  | { type: 'crash'; line: LogLine };

export type LogHubListener = (event: LogHubEvent) => void;

export interface AppendInput {
  boot?: LogBoot;
  wrapped?: true;
  stream: LogStream;
  content: string;
  timestamp?: Date;
}

export interface AttachOptions {
  driver: OrchestrationDriver;
  /** Ready/crash patterns from the server's blueprint. */
  signals?: BlueprintSignals;
  /** Historical lines to replay from the runtime when the stream opens. */
  tail?: number;
}

/**
 * Blueprint patterns are authored data, so a broken regex is an operator mistake rather
 * than a reason to fail the boot. Bad sources are dropped and the rest still apply.
 */
function compilePatterns(sources: readonly string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const source of sources) {
    try {
      // No flags: the pattern is matched exactly as the blueprint author wrote it, and a
      // `g` flag would make `.test()` stateful across lines.
      compiled.push(new RegExp(source));
    } catch {
      process.stderr.write(`ignoring unparsable blueprint log pattern: ${source}\n`);
    }
  }
  return compiled;
}

export class LogHub {
  readonly serverId: string;
  // Sequence numbers restart when a new hub replaces this one, including
  // after a panel restart. Reattaching the same hub preserves this identity.
  readonly streamId = randomUUID();

  private readonly ring: Array<LogLine | undefined>;
  private readonly listeners = new Set<LogHubListener>();

  /** Monotonic across attaches, so a client can detect a gap after a reconnect. */
  private nextSeq = 1;
  private stored = 0;

  private controller: AbortController | null = null;
  private streamGeneration = 0;
  /**
   * The newest line's timestamp, so a reattach can ask for what happened *since* rather
   * than replaying a tail the ring already holds.
   */
  private lastAt: Date | null = null;
  /** Whether a historical read has already filled this ring. See `hydrate`. */
  private hydrated = false;
  private hydrating: Promise<void> | null = null;
  /** The last stream failure, reported once by `run` rather than once per attempt. */
  private lastError: string | null = null;
  private readyPatterns: RegExp[] = [];
  private crashPatterns: RegExp[] = [];
  /** Latched per attach: a boot emits its ready line once, not once per matching line. */
  private readySeen = false;

  constructor(serverId: string) {
    this.serverId = serverId;
    this.ring = new Array<LogLine | undefined>(CAPACITY);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  get attached(): boolean {
    return this.controller !== null;
  }

  /** Returns its own unsubscribe so a caller cannot lose the reference it must release. */
  subscribe(listener: LogHubListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.unsubscribe(listener);
    };
  }

  unsubscribe(listener: LogHubListener): void {
    if (!this.listeners.delete(listener)) return;
    // The stream exists to feed watchers. With none left it is pure cost on the daemon.
    if (this.listeners.size === 0) this.detach();
  }

  append(input: AppendInput): LogLine {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    if (this.stored < CAPACITY) this.stored += 1;

    const line: LogLine = {
      seq,
      stream: input.stream,
      content: boundedContent(input.content),
      timestamp: (input.timestamp ?? new Date()).toISOString(),
    };

    this.ring[(seq - 1) % CAPACITY] = line;
    if (input.timestamp && input.stream !== 'system') this.lastAt = input.timestamp;
    const wrapped = input.wrapped || input.content.length > MAX_LINE;
    this.emit({
      type: 'line',
      line,
      ...(wrapped && { wrapped: true }),
      ...(input.boot && { boot: input.boot }),
    });
    if (!wrapped) this.matchSignals(line, input.boot);
    return line;
  }

  /** Platter's own annotation in the console — "Pulling image", "Server marked crashed". */
  system(content: string): LogLine {
    return this.append({ stream: 'system', content });
  }

  emitStatus(status: ServerStatus, exitCode: number | null = null): void {
    this.emit({ type: 'status', status, exitCode });
  }

  /** Oldest first, capped at what the ring still holds. */
  // `limit: number` is explicit because `LIMITS` is a const assertion: inferring the
  // parameter from the default would type it as the literal 500 and reject every other
  // number a caller asks for.
  backlog(limit: number = CAPACITY): LogLine[] {
    const wanted = Math.max(0, Math.min(Math.trunc(limit), this.stored));
    const lines: LogLine[] = [];
    for (let seq = this.nextSeq - wanted; seq < this.nextSeq; seq += 1) {
      const line = this.ring[(seq - 1) % CAPACITY];
      if (line) lines.push(line);
    }
    return lines;
  }

  /** True once a historical read has filled this ring, or once one is provably unnecessary. */
  get hasHistory(): boolean {
    return this.hydrated;
  }

  /**
   * Reads the container's existing output once, and puts it in front of whatever the ring
   * already holds.
   *
   * This exists because attaching and having history are different needs, and conflating
   * them cost the console everything it was for. The player tracker attaches on boot with
   * `tail: 0` — it must, or replaying a join line would reopen a session for somebody who
   * left hours ago — and `attach` is idempotent, so a console opening afterwards found a
   * stream already running and asked for nothing. On a server that had been quiet since
   * Platter restarted, the pane showed "Waiting for output. Nothing has been logged yet."
   * about a server with a full log file.
   *
   * A one-shot read rather than a second follow stream: two follow streams on one container
   * is what the reference counting exists to prevent, and this one has to end by itself.
   *
   * Lines already in the ring are dropped by timestamp so the overlap between "the last 500
   * lines" and "what arrived since the stream opened" is not printed twice.
   */
  async hydrate(driver: OrchestrationDriver, limit: number = CAPACITY): Promise<void> {
    if (this.hydrated) return;
    // Every simultaneous opener awaits the same result. Otherwise the second
    // client could receive an empty backlog and miss the subsequent rewrite.
    if (this.hydrating) return this.hydrating;
    const tail = Math.min(CAPACITY, Math.trunc(limit));
    if (!(tail > 0)) return;
    this.hydrating = this.readHistory(driver, tail);
    try {
      await this.hydrating;
    } finally {
      this.hydrating = null;
    }
  }

  private async readHistory(driver: OrchestrationDriver, tail: number): Promise<void> {
    if (this.stored === CAPACITY) {
      this.hydrated = true;
      return;
    }
    // One logical Docker line may wrap into thousands of console rows.
    // Limit rows during ingestion, including when a driver ignores tail.
    const history: LogLine[] = [];
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS);
    let total = 0;
    try {
      for await (const line of driver.streamLogs(this.serverId, { tail, follow: false, signal })) {
        if (signal.aborted) break;
        history[total++ % tail] = {
          seq: 0,
          stream: line.stream,
          content: boundedContent(line.content),
          timestamp: line.timestamp.toISOString(),
        };
      }
    } catch {
      // A running live stream may still have a useful backlog. Allow a retry
      // when we have no history at all.
      this.hydrated = this.lastAt !== null;
      return;
    }
    this.hydrated = !signal.aborted || this.lastAt !== null || total > 0;
    if (!total) return;

    // Re-read after the await. The player tracker can append new live output
    // while Docker is still delivering the historical response.
    const existing = this.backlog();
    if (existing.length === CAPACITY) return;
    const first = existing.find((row) => row.stream !== 'system')?.timestamp;
    const seen = first ? overlapAt(existing, first) : undefined;
    // Traverse newest first. Live rows overlap the end of the replay, so
    // for repeated messages we must keep the earliest copies in place.
    const earlier: LogLine[] = [];
    for (let i = 0; i < history.length && earlier.length < CAPACITY - existing.length; i++) {
      const row = history[(total - 1 - i) % tail]!;
      if (first && row.timestamp > first) continue;
      if (row.timestamp === first && seen?.(row.stream, row.content)) continue;
      earlier.push(row);
    }
    if (!earlier.length) return;

    // Panel notices can precede, follow or interrupt the older game output.
    // Merge around them without reordering or re-emitting any live event.
    const merged: LogLine[] = [];
    for (const row of existing) {
      while (
        earlier.length &&
        (row.stream !== 'system' || earlier.at(-1)!.timestamp < row.timestamp)
      ) {
        merged.push(earlier.pop()!);
      }
      merged.push(row);
    }
    this.rewrite(merged.concat(earlier.reverse()));
  }

  /**
   * Replaces the ring's contents, renumbering from one.
   *
   * Only `hydrate` calls this, and only before a console has been sent its first backlog —
   * the sequence numbers a client holds must never be renumbered underneath it.
   */
  private rewrite(lines: readonly LogLine[]): void {
    const kept = lines.slice(-CAPACITY);
    this.ring.fill(undefined);
    this.nextSeq = 1;
    this.stored = 0;
    for (const line of kept) {
      const seq = this.nextSeq;
      this.nextSeq += 1;
      this.stored = Math.min(this.stored + 1, CAPACITY);
      this.ring[(seq - 1) % CAPACITY] = { ...line, seq };
    }
    const newest = kept.findLast((row) => row.stream !== 'system');
    if (newest) this.lastAt = new Date(newest.timestamp);
  }

  /**
   * Opens the single driver stream. Idempotent: a second caller joins the existing one,
   * which is what makes "attach on every start, and on every console open" safe.
   */
  attach(options: AttachOptions): void {
    if (this.controller) return;

    this.readyPatterns = compilePatterns(options.signals?.ready ?? []);
    this.crashPatterns = compilePatterns(options.signals?.crash ?? []);
    this.readySeen = false;

    const controller = new AbortController();
    this.controller = controller;
    this.streamGeneration += 1;
    const generation = this.streamGeneration;

    // A ring with content already covers everything up to `lastAt`, so the stream asks for
    // what came after it instead of replaying a tail. Without this every reopen printed the
    // scrollback a second time underneath itself.
    // A new player or crash monitor explicitly requests only future events.
    const resume = options.tail === 0 ? null : this.lastAt;
    void this.run(options.driver, controller, generation, options.tail ?? CAPACITY, resume);
  }

  /**
   * Keeps one stream alive for as long as anybody is watching.
   *
   * A follow stream is not supposed to end while the container runs, and it does anyway:
   * the daemon restarts, the container is recreated under Platter, the log file rotates.
   * Nothing reopened it. The hub kept its subscribers and never produced another line, so
   * the server went on running and writing while Platter quietly stopped listening.
   *
   * The retry lives here rather than in `pump` so a reopen resumes from the newest line the
   * hub holds. Replaying a tail instead would print the scrollback underneath itself once
   * per reconnection.
   */
  private async run(
    driver: OrchestrationDriver,
    controller: AbortController,
    generation: number,
    tail: number,
    resume: Date | null,
  ): Promise<void> {
    let since = resume;

    for (let attempt = 0; ; attempt += 1) {
      this.lastError = null;
      since = await this.pump(driver, controller.signal, tail, since);

      // Aborted, superseded by a later attach, or nobody left to tell: all three mean stop.
      if (controller.signal.aborted) break;
      // A later attach already owns the hub; it must not have its controller cleared below.
      if (this.streamGeneration !== generation) return;
      if (this.listeners.size === 0) break;

      const wait = REOPEN_DELAYS_MS[attempt];
      if (wait === undefined) {
        this.system(
          this.lastError === null
            ? 'Live output stopped and could not be reopened. Reload the page to try again.'
            : `Live output stopped: ${this.lastError}. Reload the page to try again.`,
        );
        break;
      }

      try {
        await sleep(wait, controller.signal);
      } catch {
        break;
      }
    }

    if (this.streamGeneration === generation) this.controller = null;
  }

  /** Aborts the driver stream. Safe to call when nothing is attached. */
  detach(): void {
    const controller = this.controller;
    if (!controller) return;
    this.controller = null;
    controller.abort();
  }

  private async pump(
    driver: OrchestrationDriver,
    signal: AbortSignal,
    tail: number,
    since: Date | null,
  ): Promise<Date | null> {
    // Docker accepts a whole-second cursor. Skip earlier rows, then
    // discount exactly the copies already seen in the last millisecond.
    // A different message in that millisecond must still reach the game.
    const seen = since ? overlapAt(this.backlog(), since.toISOString()) : undefined;
    let latest = since;
    try {
      const options = since ? { since, signal } : { tail, signal };
      for await (const line of driver.streamLogs(this.serverId, options)) {
        if (signal.aborted) break;
        if (since && line.timestamp <= since) {
          if (line.timestamp < since) continue;
          if (seen?.(line.stream, boundedContent(line.content))) continue;
        }
        latest = line.timestamp;
        this.append(line);
      }
    } catch (error) {
      // An aborted stream is how every detach ends, and a stream that ends on its own is
      // about to be reopened. `run` decides whether this is worth a line in the console —
      // saying it here would print the same sentence once per attempt.
      if (!signal.aborted) {
        this.lastError = error instanceof Error ? error.message : 'unknown error';
      }
    }
    return latest;
  }

  private matchSignals(line: LogLine, boot?: LogBoot): void {
    // System lines are Platter's own words. Scanning them would let "server crashed" in a
    // status annotation re-trigger the crash signal that produced it.
    if (line.stream === 'system') return;

    if (!this.readySeen && this.readyPatterns.some((pattern) => pattern.test(line.content))) {
      this.readySeen = true;
      this.emit({ type: 'ready', line, ...(boot && { boot }) });
    }
    if (this.crashPatterns.some((pattern) => pattern.test(line.content))) {
      this.emit({ type: 'crash', line });
    }
  }

  private emit(event: LogHubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        // One broken watcher must not cost every other watcher the rest of the console.
        process.stderr.write(`log hub listener failed for ${this.serverId}: ${String(error)}\n`);
      }
    }
  }
}

const hubs = new Map<string, LogHub>();

export function getLogHub(serverId: string): LogHub {
  const existing = hubs.get(serverId);
  if (existing) return existing;
  const hub = new LogHub(serverId);
  hubs.set(serverId, hub);
  return hub;
}

/** Called when a server is deleted; without it the map is a slow leak. */
export function dropLogHub(serverId: string): void {
  const hub = hubs.get(serverId);
  if (!hub) return;
  hub.detach();
  hubs.delete(serverId);
}

export function resetLogHubs(): void {
  for (const hub of hubs.values()) hub.detach();
  hubs.clear();
}
