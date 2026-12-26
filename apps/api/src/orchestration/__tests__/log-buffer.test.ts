import { describe, expect, it } from 'vitest';
import { LIMITS } from '@platter/shared';
import { Deferred } from '../../lib/async.js';
import type { DriverLogLine, LogStreamOptions, OrchestrationDriver } from '../driver.js';
import { LogHub } from '../log-buffer.js';

/**
 * The console's scrollback, and the two ways it used to be wrong.
 *
 * Both came from the same conflation: that a hub with a stream open is a hub that has the
 * server's history. It is not. The player tracker opens a stream on every boot with
 * `tail: 0` — it must, because replaying a join line would reopen a session for somebody
 * who left hours ago — and `attach` is idempotent, so a console opening afterwards joined
 * a stream carrying no history and asked for none. On a server that had been quiet since
 * Platter last restarted, the pane said "Waiting for output. Nothing has been logged yet."
 * about a server with a full log file.
 *
 * The other direction was just as visible: a hub whose ring already held the scrollback
 * replayed the same tail from the daemon on every reopen, printing the history underneath
 * itself once per visit.
 */

interface FakeDriverOptions {
  /** What the container has already written, oldest first. */
  history?: DriverLogLine[];
}

/**
 * The smallest driver that can answer both questions the hub asks.
 *
 * Hand-written rather than `MockDriver` because what is under test is the *arguments* the
 * hub passes — whether it asks for a tail or for what happened since — and a fake that
 * records them states that directly.
 */
class FakeDriver {
  readonly calls: LogStreamOptions[] = [];
  private readonly history: DriverLogLine[];
  /** Resolves once a follow stream is actually being consumed, so a test can await it. */
  private following: (() => void) | null = null;

  constructor(options: FakeDriverOptions = {}) {
    this.history = options.history ?? [];
  }

  streamLogs(_serverId: string, options: LogStreamOptions = {}): AsyncIterable<DriverLogLine> {
    this.calls.push(options);
    const history = this.history;
    const since = options.since?.getTime() ?? null;
    const follow = options.follow !== false;
    const markFollowing = (): void => {
      const notify = this.following;
      this.following = null;
      notify?.();
    };

    return {
      async *[Symbol.asyncIterator]() {
        for (const line of history) {
          if (since !== null && line.timestamp.getTime() <= since) continue;
          yield line;
        }
        if (!follow) return;
        // A follow stream stays open. Nothing else arrives in these tests; the point is
        // that it does not end, so `attached` stays true the way a real one does.
        markFollowing();
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
  }

  asDriver(): OrchestrationDriver {
    return this as unknown as OrchestrationDriver;
  }
}

function line(seconds: number, content: string): DriverLogLine {
  return {
    stream: 'stdout',
    content,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)),
  };
}

const HISTORY = [line(1, 'Starting minecraft server'), line(2, 'Preparing level'), line(3, 'Done')];

describe('a hub attached without history', () => {
  /**
   * The reported bug, in one test: Platter restarts, the player tracker attaches with no
   * history, and the operator opens a console. Before `hydrate` existed this asserted an
   * empty backlog, which is what the pane showed.
   */
  it('can still be caught up, which is what the console needs', async () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_quiet');

    // What `startTracker` does on boot: follow, but replay nothing.
    hub.attach({ driver: driver.asDriver(), tail: 0 });
    expect(hub.attached).toBe(true);
    expect(hub.backlog()).toHaveLength(0);

    await hub.hydrate(driver.asDriver());

    expect(hub.backlog().map((entry) => entry.content)).toEqual([
      'Starting minecraft server',
      'Preparing level',
      'Done',
    ]);
    hub.detach();
  });

  it('reads the history once, however many consoles open at the same moment', async () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_busy');

    await Promise.all([hub.hydrate(driver.asDriver()), hub.hydrate(driver.asDriver())]);

    const reads = driver.calls.filter((call) => call.follow === false);
    expect(reads).toHaveLength(1);
    expect(hub.backlog()).toHaveLength(3);
  });

  it('makes simultaneous readers wait and preserves lines received during a slow replay', async () => {
    const hub = new LogHub('srv_slow');
    const gate = new Deferred<void>();
    const driver = new FakeDriver();
    let reads = 0;
    driver.streamLogs = async function* () {
      reads += 1;
      yield HISTORY[0]!;
      await gate.promise;
      yield HISTORY[1]!;
      yield HISTORY[2]!;
    };
    const first = hub.hydrate(driver.asDriver());
    const second = hub.hydrate(driver.asDriver()).then(() => hub.backlog());
    await Promise.resolve();
    expect(hub.hasHistory).toBe(false);
    hub.append(HISTORY[2]!);
    hub.append(line(4, 'A player joined'));
    gate.resolve();
    const visible = await second;
    await first;
    expect(reads).toBe(1);
    expect(hub.hasHistory).toBe(true);
    expect(visible.map((entry) => entry.content)).toEqual([
      ...HISTORY.map((entry) => entry.content),
      'A player joined',
    ]);
    expect(hub.backlog()).toEqual(visible);
  });

  it('keeps distinct output and repeated rows at the live millisecond boundary', async () => {
    const hub = new LogHub('srv_burst');
    const rows = [
      line(2, 'Tick'),
      line(2, 'Before live'),
      { ...line(2, 'Tick'), stream: 'stderr' as const },
      line(2, 'Tick'),
      line(2, 'Running'),
    ];
    const driver = new FakeDriver({ history: rows });
    const events: string[] = [];
    const off = hub.subscribe((event) => {
      if (event.type === 'line') events.push(event.line.content);
    });
    const readers = [hub.hydrate(driver.asDriver()), hub.hydrate(driver.asDriver())];
    hub.append(rows[3]!);
    hub.append(rows[4]!);
    hub.append(line(3, 'After replay'));
    await Promise.all(readers);
    expect(driver.calls).toHaveLength(1);
    expect(hub.backlog().map(({ stream, content }) => [stream, content])).toEqual(
      [...rows, line(3, 'After replay')].map(({ stream, content }) => [stream, content]),
    );
    expect(events).toEqual(['Tick', 'Running', 'After replay']);
    off();
  });

  it('permits retry with only system notices and resumes at the last game row', async () => {
    const hub = new LogHub('srv_notices');
    const notice = (time: number, content: string) =>
      hub.append({ ...line(time, content), stream: 'system' });
    notice(0, 'Starting');
    const broken = new FakeDriver();
    broken.streamLogs = () => {
      throw new Error('unavailable');
    };
    await hub.hydrate(broken.asDriver());
    expect(hub.hasHistory).toBe(false);
    notice(2, 'Still waiting');
    const driver = new FakeDriver({ history: [line(1, 'Loading'), line(3, 'Ready')] });
    const read = hub.hydrate(driver.asDriver());
    notice(4, 'Panel updated');
    await read;
    expect(hub.backlog().map((row) => row.content)).toEqual([
      'Starting',
      'Loading',
      'Still waiting',
      'Ready',
      'Panel updated',
    ]);
    expect(hub.backlog().map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    notice(5, 'Console reopened');
    hub.attach({ driver: driver.asDriver() });
    expect(driver.calls.at(-1)?.since?.getTime()).toBe(line(3, '').timestamp.getTime());
    hub.detach();
  });

  it('keeps existing notices and live output when a long replay fills the ring', async () => {
    const hub = new LogHub('srv_filled');
    const history = Array.from({ length: 540 }, (_, i) => line(i + 1, String(i + 1)));
    const driver = new FakeDriver({ history });
    hub.append({ ...line(0, 'Starting'), stream: 'system' });
    const read = hub.hydrate(driver.asDriver());
    hub.append(line(540, '540'));
    hub.append(line(541, 'New'));
    await read;
    const rows = hub.backlog();
    expect(rows).toHaveLength(LIMITS.consoleScrollback);
    expect(rows[0]?.content).toBe('Starting');
    expect(rows[1]?.content).toBe('43');
    expect(rows.slice(-3).map((row) => row.content)).toEqual(['539', '540', 'New']);
  });

  it('wraps the history ring when the driver returns more than the requested tail', async () => {
    const hub = new LogHub('srv_many');
    const last = 'a'.repeat(LIMITS.maxConsoleLineLength - 2);
    const history = Array.from({ length: 1004 }, (_, index) => line(index, String(index)));
    history.push(line(1004, last + '🗺!'));
    const driver = new FakeDriver({ history });
    await hub.hydrate(driver.asDriver(), 3);
    expect(hub.backlog().map((entry) => entry.content)).toEqual(['1002', '1003', last + '…']);
    expect(hub.system(last + '🗺!').content).toBe(last + '…');
    expect(driver.calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('allows a second history request after a failed first read and clamps the requested length', async () => {
    const hub = new LogHub('srv_retry');
    const driver = new FakeDriver({ history: HISTORY });
    const broken = new FakeDriver();
    broken.streamLogs = () => {
      throw new Error('offline');
    };
    await hub.hydrate(broken.asDriver());
    expect(hub.hasHistory).toBe(false);
    await hub.hydrate(driver.asDriver(), Number.MAX_SAFE_INTEGER);
    expect(driver.calls[0]?.tail).toBe(LIMITS.consoleScrollback);
    expect(hub.backlog()).toHaveLength(3);
  });

  it('asks for history as a one-shot read, never a second follow stream', async () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_oneshot');

    await hub.hydrate(driver.asDriver());

    expect(driver.calls).toHaveLength(1);
    expect(driver.calls[0]?.follow).toBe(false);
  });

  it('does not print a line twice when the live stream already delivered it', async () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_overlap');

    // The newest history line arrived live before anybody asked for the history.
    hub.append({ stream: 'stdout', content: 'Done', timestamp: HISTORY[2]!.timestamp });

    await hub.hydrate(driver.asDriver());

    const contents = hub.backlog().map((entry) => entry.content);
    expect(contents).toEqual(['Starting minecraft server', 'Preparing level', 'Done']);
    expect(contents.filter((entry) => entry === 'Done')).toHaveLength(1);
  });

  it('renumbers so the backlog reads oldest first after history is put in front', async () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_order');

    hub.append({ stream: 'stdout', content: 'A player joined', timestamp: line(9, '').timestamp });
    await hub.hydrate(driver.asDriver());

    const backlog = hub.backlog();
    expect(backlog.map((entry) => entry.content)).toEqual([
      'Starting minecraft server',
      'Preparing level',
      'Done',
      'A player joined',
    ]);
    expect(backlog.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
  });
});

describe('reattaching a hub that already has scrollback', () => {
  /**
   * The duplication half. A console closing detaches the stream and the ring survives, so
   * the next open must ask for what happened *since* the newest line rather than replaying
   * a tail it is already holding.
   */
  it('resumes from the newest line instead of replaying the tail', async () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_reopen');

    await hub.hydrate(driver.asDriver());
    hub.attach({ driver: driver.asDriver() });
    hub.detach();
    hub.attach({ driver: driver.asDriver() });

    const follows = driver.calls.filter((call) => call.follow !== false);
    expect(follows).toHaveLength(2);
    for (const call of follows) {
      expect(call.since, 'a reattach must resume, not replay').toBeInstanceOf(Date);
      expect(call.since?.toISOString()).toBe(HISTORY[2]!.timestamp.toISOString());
    }

    hub.detach();
    expect(hub.backlog().map((entry) => entry.content)).toEqual([
      'Starting minecraft server',
      'Preparing level',
      'Done',
    ]);
  });

  it('asks for no history when mounting a fresh player tracker after an earlier session', () => {
    const driver = new FakeDriver();
    const hub = new LogHub('srv_no_replay');
    hub.append(line(8, 'A previous crash'));
    hub.attach({ driver: driver.asDriver(), tail: 0 });
    expect(driver.calls[0]?.since).toBeUndefined();
    expect(driver.calls[0]?.tail).toBe(0);
    hub.detach();
  });

  it('discounts only previously seen copies when the daemon rounds the cursor down', async () => {
    const processed = new Deferred<void>();
    const cursor = new Date('2026-12-26T12:00:00.321Z');
    const row = { ...line(1, 'Tick'), timestamp: cursor };
    const driver = new FakeDriver();
    driver.streamLogs = async function* () {
      yield { ...row, timestamp: new Date(cursor.getTime() - 1), content: 'Old crash' };
      yield row;
      yield { ...row, content: 'Different' };
      yield row;
      yield row;
      yield { ...row, content: 'Newer', timestamp: new Date(cursor.getTime() + 1) };
      processed.resolve();
    };
    const hub = new LogHub('srv_round');
    hub.append(row);
    hub.append(row);
    hub.attach({ driver: driver.asDriver() });
    await processed.promise;
    expect(hub.backlog().map((entry) => entry.content)).toEqual([
      'Tick',
      'Tick',
      'Different',
      'Tick',
      'Newer',
    ]);
    hub.detach();
  });

  it('delivers long output without treating a wrapped fragment as a game signal', async () => {
    const processed = new Deferred<void>();
    const driver = new FakeDriver();
    driver.streamLogs = async function* () {
      yield { ...line(1, 'Crash'), wrapped: true };
      yield { ...line(2, 'Ready'), wrapped: true };
      yield line(3, 'Ready');
      processed.resolve();
    };
    const hub = new LogHub('srv_signals');
    const events: string[] = [];
    const off = hub.subscribe((event) => events.push(event.type));
    hub.attach({
      driver: driver.asDriver(),
      signals: { ready: ['^Ready$'], crash: ['^Crash$'], playerJoin: [], playerLeave: [] },
    });
    await processed.promise;
    off();
    expect(events).toEqual(['line', 'line', 'line', 'ready']);
  });

  it('asks for a tail on a cold hub, where there is nothing to resume from', () => {
    const driver = new FakeDriver({ history: HISTORY });
    const hub = new LogHub('srv_cold');

    hub.attach({ driver: driver.asDriver() });

    expect(driver.calls[0]?.since).toBeUndefined();
    expect(driver.calls[0]?.tail).toBeGreaterThan(0);
    hub.detach();
  });
});
