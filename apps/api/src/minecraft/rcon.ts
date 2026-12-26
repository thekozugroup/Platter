import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { PlatterError } from '@platter/shared';
import type { FastifyBaseLogger } from 'fastify';

/**
 * A Source RCON client.
 *
 * Platter uses this protocol for Minecraft Java. Both a native socket and a
 * verified Docker relay carry the same framing, deadlines and authentication.
 *
 * The wire format is little-endian and length-prefixed:
 *
 *   int32 length     bytes that follow, excluding this field
 *   int32 id         echoed by the server, which is the only way to correlate a response
 *   int32 type       3 = auth, 2 = auth response / command, 0 = response value
 *   bytes body       the command or its output
 *   byte  0          terminates the body
 *   byte  0          terminates the packet
 */

export const RCON_TYPE = {
  auth: 3,
  /** Doubles as SERVERDATA_AUTH_RESPONSE on the way back — the protocol reuses the number. */
  command: 2,
  response: 0,
  /**
   * Not in the protocol. Any type a server does not implement will do; this one is used
   * for the end-of-response sentinel described on `command` below.
   */
  sentinel: 100,
} as const;

/** Header is length + id + type; the body is followed by two NUL bytes. */
const HEADER_BYTES = 12;
const TERMINATOR_BYTES = 2;
const MIN_PAYLOAD_BYTES = 10;

/**
 * Source caps a single response packet at 4096 bytes and every implementation follows it,
 * so anything claiming much more is a desynchronised stream rather than a large reply —
 * and a length field read from a socket is attacker-influenced input in the general case.
 */
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_BUFFERED_BYTES = 256 * 1024;
/** A `list` on a 500-player server is a few kilobytes; a megabyte is already pathological. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

// Bound commands waiting behind a slow server, including the in-flight one.
// Admit ordinary bursts of player requests without accumulating megabytes
// of longer commands per pooled connection.
const MAX_COMMANDS = 32;
const MAX_COMMAND_BYTES = 256 * 1024;

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

export interface RconPacket {
  id: number;
  type: number;
  body: string;
}

/**
 * Why RCON could not be used. Callers switch on this to decide between "fix your
 * configuration" and "try again in a moment", so the two families are kept distinct.
 */
export type RconFailure =
  | 'not_supported'
  | 'not_enabled'
  | 'no_password'
  | 'offline'
  | 'unreachable'
  | 'timeout'
  | 'auth_failed'
  | 'protocol_error';

/** Transport failures are worth retrying; a misconfiguration is not. */
const RETRYABLE_FAILURES: readonly RconFailure[] = ['unreachable', 'timeout'];

export function rconError(reason: RconFailure, message: string, cause?: unknown): PlatterError {
  return new PlatterError(
    RETRYABLE_FAILURES.includes(reason) ? 'service_unavailable' : 'invalid_state',
    message,
    // Surfaced in `details` so a client can offer the right recovery — the code alone
    // cannot distinguish "turn RCON on" from "the password is wrong".
    { details: { rcon: [reason] }, cause },
  );
}

/** The reason from a `PlatterError` this module raised, or null for anything else. */
export function rconFailureOf(error: unknown): RconFailure | null {
  if (!(error instanceof PlatterError)) return null;
  const reason = error.details?.['rcon']?.[0];
  return typeof reason === 'string' ? (reason as RconFailure) : null;
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/**
 * Bodies are encoded as UTF-8.
 *
 * The Source specification says ASCII and Minecraft historically used the JVM's default
 * charset, which in every container image Platter runs is UTF-8. Player names are ASCII
 * either way; this only matters for output carrying section signs or accented MOTDs, where
 * UTF-8 is what the servers actually emit.
 */
export function encodeRconPacket(packet: RconPacket): Buffer {
  const body = Buffer.from(packet.body, 'utf8');
  if (body.length + MIN_PAYLOAD_BYTES > MAX_PAYLOAD_BYTES) {
    throw rconError('protocol_error', 'That command is too long to send over RCON.');
  }

  const payloadLength = 4 + 4 + body.length + TERMINATOR_BYTES;
  const buffer = Buffer.alloc(4 + payloadLength);
  buffer.writeInt32LE(payloadLength, 0);
  buffer.writeInt32LE(packet.id, 4);
  buffer.writeInt32LE(packet.type, 8);
  body.copy(buffer, HEADER_BYTES);
  // The two trailing NULs are already zero from `alloc`; written for nothing but clarity
  // about where the frame ends.
  buffer.writeUInt8(0, HEADER_BYTES + body.length);
  buffer.writeUInt8(0, HEADER_BYTES + body.length + 1);
  return buffer;
}

/**
 * Incremental frame decoder.
 *
 * TCP gives no message boundaries: one `data` event can carry half a packet or six of
 * them, so the leftover has to survive between chunks. Kept as a class rather than a
 * closure so the multi-packet case can be tested by feeding it deliberately split input.
 */
export class RconPacketReader {
  private readonly prefix = Buffer.alloc(4);
  private partial: Buffer = this.prefix;
  private used = 0;

  push(chunk: Buffer): RconPacket[] {
    const packets: RconPacket[] = [];
    this.read(chunk, (frame, start, end) => {
      packets.push({
        id: frame.readInt32LE(start + 4),
        type: frame.readInt32LE(start + 8),
        body: frame.toString('utf8', start + HEADER_BYTES, end - TERMINATOR_BYTES),
      });
    });
    return packets;
  }

  private frameSize(buffer: Buffer, offset: number): number {
    const length = buffer.readInt32LE(offset);
    if (length < MIN_PAYLOAD_BYTES || length > MAX_PAYLOAD_BYTES) {
      this.reset();
      throw rconError('protocol_error', 'The RCON server sent a frame Platter cannot read.');
    }
    return 4 + length;
  }

  /** Read complete frames directly from the TCP chunk. Only a split frame
   * needs a private allocation. Never retain an incoming socket buffer. */
  read(chunk: Buffer, receive: (frame: Buffer, start: number, end: number) => void): void {
    if (this.used + chunk.length > MAX_BUFFERED_BYTES) {
      this.reset();
      throw rconError('protocol_error', 'The RCON server sent more data than Platter will buffer.');
    }
    let offset = 0;
    while (offset < chunk.length) {
      if (this.used === 0 && chunk.length - offset >= 4) {
        const size = this.frameSize(chunk, offset);
        if (chunk.length - offset >= size) {
          receive(chunk, offset, offset + size);
          offset += size;
          continue;
        }
        this.partial = Buffer.alloc(size);
      }
      const take = Math.min(this.partial.length - this.used, chunk.length - offset);
      chunk.copy(this.partial, this.used, offset, offset + take);
      offset += take;
      this.used += take;
      if (this.used < this.partial.length) return;
      if (this.partial === this.prefix) {
        this.partial = Buffer.alloc(this.frameSize(this.prefix, 0));
        this.prefix.copy(this.partial);
        continue;
      }
      const frame = this.partial;
      this.reset();
      receive(frame, 0, frame.length);
    }
  }

  reset(): void {
    this.partial = this.prefix;
    this.used = 0;
  }

  get buffered(): number {
    return this.used;
  }
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export interface RconRelay {
  /** The exact game container. A replacement must retire any pooled stream. */
  containerId: string;
  /** The registry reuses this identity only while the daemon endpoint is unchanged. */
  driver?: object;
  open: (signal: AbortSignal) => Promise<Duplex>;
}

export interface RconEndpoint {
  relay?: RconRelay;
  host: string;
  port: number;
  password: string;
}

export interface RconConnectionOptions {
  connectTimeoutMs?: number;
  /** Admission through reply, including queue time and connection setup. */
  commandTimeoutMs?: number;
  logger?: FastifyBaseLogger;
  /** Names the connection in logs. Never the endpoint, which carries the password. */
  label?: string;
}

function commandBytes(line: string): number {
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes + MIN_PAYLOAD_BYTES > MAX_PAYLOAD_BYTES) {
    throw new PlatterError('bad_request', 'That command is too long to send over RCON.');
  }
  return bytes;
}

// A particular request's deadline or uncertain outcome must not become
// the pooled transport error returned to unrelated callers.
class CommandError extends PlatterError {}

function expired(): PlatterError {
  return new CommandError(
    'rate_limited',
    'RCON ran out of time before this command could be sent. Try again shortly.',
    {
      details: { rcon: ['timeout'] },
    },
  );
}

function deliveryError(error: unknown, sent: boolean): PlatterError {
  const failure =
    error instanceof PlatterError ? error : rconError('unreachable', 'The RCON connection failed.');
  if (sent) {
    return new CommandError(
      failure.code,
      failure.message + ' The command may have run. Check the server before sending it again.',
      { details: failure.details, retryable: false },
    );
  }
  return new CommandError(
    failure.code,
    'The RCON connection closed before this queued command was sent.',
    { details: failure.details, retryable: failure.retryable },
  );
}

// A caller's own deadline may expire before the connection timeout.
// Only a transport timeout should apply a cooldown to the whole pool key.
function handshakeTimer(
  job: QueuedCommand,
  settle: (error: unknown) => void,
  message: string,
): NodeJS.Timeout {
  const remaining = Math.ceil(job.deadline - performance.now());
  const timer = setTimeout(
    () => settle(remaining < job.connectTimeoutMs ? expired() : rconError('timeout', message)),
    Math.max(1, Math.min(job.connectTimeoutMs, remaining)),
  );
  timer.unref();
  return timer;
}

interface QueuedCommand {
  deadline: number;
  minimumReplyMs: number;
  connectTimeoutMs: number;
  waiting?: NodeJS.Timeout;
  sent: boolean;
  line: string;
  bytes: number;
  resolve: (body: string) => void;
  reject: (error: unknown) => void;
}

interface PendingCommand {
  commandId: number;
  sentinelId: number;
  body: Buffer | null;
  bytes: number;
  resolve: (body: string) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * One authenticated socket to one server.
 *
 * Commands are serialised. RCON ids would technically allow several in flight, but the
 * game servers execute them on the main thread one at a time anyway, and a single
 * outstanding request is what makes the sentinel below unambiguous.
 */
export class RconConnection {
  readonly #endpoint: Readonly<RconEndpoint>;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly logger: FastifyBaseLogger | undefined;
  private readonly label: string;

  private socket: Duplex | null = null;
  private relayController: AbortController | null = null;
  private readonly reader = new RconPacketReader();
  private pending: PendingCommand | null = null;
  /** Set only between writing the auth packet and resolving it; see `authenticate`. */
  private authHandler: ((id: number, type: number) => void) | null = null;
  /** Rejects whichever handshake leg is active when the connection is closed. */
  private handshakeReject: ((error: unknown) => void) | null = null;
  readonly #queue: QueuedCommand[] = [];
  private queuedBytes = 0;
  private authed = false;
  private disposed = false;
  /** Wraps at 2^30 so an id stays a positive int32 in a daemon that runs for months. */
  private nextId = 1;

  lastUsedAt = Date.now();

  constructor(endpoint: RconEndpoint, options: RconConnectionOptions = {}) {
    // Keep a snapshot even if the caller later mutates its endpoint object.
    // No pool fingerprint, duplicated password or password-derived log field.
    this.#endpoint = {
      host: endpoint.host,
      port: endpoint.port,
      password: endpoint.password,
      ...(endpoint.relay ? { relay: { ...endpoint.relay } } : {}),
    };
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.logger = options.logger;
    this.label = options.label ?? `${endpoint.host}:${endpoint.port}`;
  }

  matches(endpoint: RconEndpoint): boolean {
    return (
      endpoint.host === this.#endpoint.host &&
      endpoint.port === this.#endpoint.port &&
      endpoint.password === this.#endpoint.password &&
      endpoint.relay?.containerId === this.#endpoint.relay?.containerId &&
      endpoint.relay?.driver === this.#endpoint.relay?.driver
    );
  }

  get busy(): boolean {
    return this.#queue.length !== 0;
  }

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.authed;
  }

  /**
   * Runs one command and returns its full output.
   *
   * **The multi-packet problem.** A response longer than 4096 bytes is split across
   * several packets, and nothing in the protocol says how many are coming: the last packet
   * of a long reply is indistinguishable from the only packet of a short one. `list` on a
   * busy server and `whitelist list` both cross that line routinely, and a naive client
   * silently returns the first 4 KB.
   *
   * The fix every serious implementation uses: immediately after the command, send a
   * second packet with a type the server does not implement and a *different* id. RCON
   * answers requests in order, so the reply to that dummy — Minecraft says
   * "Unknown request 64", Source returns an empty value — can only arrive after the last
   * packet of the real response. Its id is the sentinel. Everything tagged with the
   * command's id that arrives before it is the answer, concatenated in order.
   *
   * Keying on the id (rather than counting packets) is also what makes a timed-out command
   * safe: its late packets carry an id nothing is waiting for and are dropped, instead of
   * being mistaken for the next command's output.
   */
  async command(
    line: string,
    timeouts: Pick<RconConnectionOptions, 'commandTimeoutMs' | 'connectTimeoutMs'> = {},
  ): Promise<string> {
    const budget = timeouts.commandTimeoutMs ?? this.commandTimeoutMs;
    if (this.disposed) throw rconError('offline', 'This RCON connection has been closed.');
    const bytes = commandBytes(line);
    if (this.#queue.length >= MAX_COMMANDS || this.queuedBytes + bytes > MAX_COMMAND_BYTES) {
      throw new PlatterError(
        'rate_limited',
        'The RCON queue is full. This command was not sent. Try again shortly.',
      );
    }
    if (!Number.isFinite(budget) || budget < 1 || budget > 0x7fffffff) throw expired();
    return new Promise<string>((resolve, reject) => {
      const job: QueuedCommand = {
        line,
        bytes,
        resolve,
        reject,
        sent: false,
        deadline: performance.now() + budget,
        connectTimeoutMs: timeouts.connectTimeoutMs ?? this.connectTimeoutMs,
        // Leave up to two Minecraft ticks for a reply. Short caller budgets
        // reserve half their window, so no command goes out with ~0 ms left.
        minimumReplyMs: Math.min(100, Math.max(1, budget / 2)),
      };
      this.#queue.push(job);
      this.queuedBytes += bytes;
      if (this.#queue.length === 1) {
        void this.drain();
        return;
      }
      // A short-budget request may expire before the head. Release its
      // place immediately, even if the head is still authenticating.
      job.waiting = setTimeout(() => {
        const index = this.#queue.indexOf(job);
        if (index <= 0) return;
        this.#queue.splice(index, 1);
        this.queuedBytes -= bytes;
        reject(expired());
      }, budget);
      job.waiting.unref();
    });
  }

  private async drain(): Promise<void> {
    // Keep the head in the queue until settled. One owner executes each line
    // exactly once, including while the first caller is opening the socket.
    while (this.#queue.length > 0) {
      const job = this.#queue[0]!;
      clearTimeout(job.waiting);
      try {
        job.resolve(await this.execute(job));
      } catch (error) {
        job.reject(job.sent ? deliveryError(error, true) : error);
        if (!this.connected && !(error instanceof CommandError)) {
          // A failed handshake or retired socket invalidates this burst.
          // Do not reconnect per waiter or replay commands on a new target.
          const failure = deliveryError(error, false);
          for (const queued of this.#queue.slice(1)) {
            clearTimeout(queued.waiting);
            queued.reject(failure);
          }
          this.#queue.length = 0;
          this.queuedBytes = 0;
          return;
        }
      }
      this.#queue.shift();
      this.queuedBytes -= job.bytes;
    }
  }

  private async execute(job: QueuedCommand): Promise<string> {
    if (this.disposed) throw rconError('offline', 'This RCON connection has been closed.');
    if (job.deadline - performance.now() < job.minimumReplyMs) throw expired();
    if (!this.connected) await this.connect(job);
    if (this.disposed) throw rconError('offline', 'This RCON connection has been closed.');

    const socket = this.socket;
    if (!socket) throw rconError('unreachable', `RCON to ${this.label} is not connected.`);

    const commandId = this.takeId();
    const sentinelId = this.takeId();
    const command = encodeRconPacket({ id: commandId, type: RCON_TYPE.command, body: job.line });
    const remaining = job.deadline - performance.now();
    if (remaining < job.minimumReplyMs) throw expired();

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending;
        this.pending = null;
        if (!pending) return;
        // Partial output is kept rather than discarded: a server that ignores the sentinel
        // packet entirely (some heavily modded builds do) would otherwise fail every
        // command, and the id keying above means what we have is genuinely this command's.
        if (pending.body !== null) {
          this.logger?.warn(
            { rcon: this.label, bytes: pending.bytes },
            'RCON response ended without its sentinel; returning what arrived',
          );
          resolve(pending.body.toString('utf8', 0, pending.bytes));
          return;
        }
        // A Docker attachment can still hold bytes even when its outer
        // Duplex reports no pending writes. Retire it before another job
        // can queue behind an unanswered command. A direct socket with
        // fully flushed writes can still discard late replies by ID.
        if (this.#endpoint.relay || socket.writableLength > 0) this.teardown();
        reject(rconError('timeout', `${this.label} did not answer an RCON command in time.`));
      }, Math.ceil(remaining));
      timer.unref();

      this.pending = { commandId, sentinelId, body: null, bytes: 0, resolve, reject, timer };
      this.lastUsedAt = Date.now();

      try {
        job.sent = true;
        socket.write(command);
        socket.write(encodeRconPacket({ id: sentinelId, type: RCON_TYPE.sentinel, body: '' }));
      } catch (error) {
        this.fail(rconError('unreachable', `Could not write to RCON on ${this.label}.`, error));
      }
    }).finally(() => {
      const pending = this.pending;
      if (pending && pending.commandId === commandId) {
        clearTimeout(pending.timer);
        this.pending = null;
      }
    });
  }

  /** Ids stay positive and small so a wrap can never collide with the -1 auth sentinel. */
  private takeId(): number {
    const id = this.nextId;
    this.nextId = id >= 0x3fff_ffff ? 1 : id + 1;
    return id;
  }

  private openRelay(relay: RconRelay, job: QueuedCommand): Promise<Duplex> {
    const controller = new AbortController();
    this.relayController = controller;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        this.handshakeReject = null;
      };
      const fail = (error: unknown) => {
        if (settled) return;
        finish();
        reject(error);
      };
      const timer = handshakeTimer(
        job,
        fail,
        'The private RCON connection to ' + this.label + ' timed out.',
      );
      this.handshakeReject = fail;
      // Docker can complete a create after cancellation. Never authenticate on
      // such a stream, even if the same server has already started again.
      const unavailable = () =>
        fail(rconError('unreachable', 'Could not open private RCON for ' + this.label + '.'));
      try {
        void relay.open(controller.signal).then((stream) => {
          if (
            settled ||
            controller.signal.aborted ||
            stream.destroyed ||
            stream.readableEnded ||
            stream.writableEnded
          ) {
            stream.on('error', () => undefined);
            stream.destroy();
            unavailable();
            return;
          }
          finish();
          resolve(stream);
        }, unavailable);
      } catch {
        unavailable();
      }
    });
  }

  private openTcp(socket: Socket, job: QueuedCommand): Promise<void> {
    // Don't delay the sentinel behind the command on an interactive channel.
    socket.setNoDelay(true);
    return new Promise<void>((resolve, reject) => {
      const settle = (error?: unknown): void => {
        clearTimeout(timer);
        socket.removeListener('connect', onConnect);
        this.handshakeReject = null;
        if (error === undefined) resolve();
        else reject(error);
      };
      const onConnect = () => settle();
      const timer = handshakeTimer(
        job,
        settle,
        'RCON on ' + this.label + ' did not accept a connection in time.',
      );
      this.handshakeReject = settle;
      socket.once('connect', onConnect);
      try {
        socket.connect({ host: this.#endpoint.host, port: this.#endpoint.port });
      } catch (error) {
        settle(rconError('unreachable', 'Could not reach RCON on ' + this.label + '.', error));
      }
    });
  }

  private async connect(job: QueuedCommand): Promise<void> {
    this.teardown();
    try {
      const relay = this.#endpoint.relay;
      const socket = relay ? await this.openRelay(relay, job) : new Socket();
      this.socket = socket;
      socket.on('error', (error: Error) => {
        if (this.socket !== socket) return;
        this.fail(
          rconError(
            'unreachable',
            'The RCON connection to ' + this.label + ' failed.',
            relay ? undefined : error,
          ),
        );
      });
      const lost = () => {
        if (this.socket !== socket) return;
        this.fail(rconError('unreachable', 'The RCON connection to ' + this.label + ' closed.'));
      };
      socket.on('close', lost);
      socket.on('end', lost);
      if (this.disposed || socket.destroyed || socket.readableEnded || socket.writableEnded)
        throw rconError('offline', 'The RCON connection was closed.');
      if (!relay && socket instanceof Socket) await this.openTcp(socket, job);
      if (this.socket !== socket) throw rconError('offline', 'The RCON connection was closed.');
      socket.on('data', (chunk: Buffer) => {
        if (this.socket === socket) this.onData(chunk);
      });
      if (job.deadline - performance.now() < job.minimumReplyMs) throw expired();
      await this.authenticate(socket, job);
      if (this.socket !== socket) throw rconError('offline', 'The RCON connection was closed.');
      this.authed = true;
    } catch (error) {
      this.teardown();
      throw error;
    }
  }

  /**
   * The password is written to the socket and never anywhere else — not into an error
   * message, not into a log line, not into the connection's label. An operator reading a
   * debug log must not come away holding their own server's RCON credentials.
   */
  private async authenticate(socket: Duplex, job: QueuedCommand): Promise<void> {
    const id = this.takeId();

    await new Promise<void>((resolve, reject) => {
      const settle = (error?: unknown): void => {
        clearTimeout(timer);
        this.authHandler = null;
        this.handshakeReject = null;
        if (error === undefined) resolve();
        else reject(error);
      };

      const timer = handshakeTimer(
        job,
        settle,
        'RCON on ' + this.label + ' did not answer the handshake.',
      );

      // So a socket that dies mid-handshake fails immediately instead of waiting out the
      // full connect timeout.
      this.handshakeReject = settle;

      this.authHandler = (responseId, type): void => {
        // Source sends an empty SERVERDATA_RESPONSE_VALUE before the real answer. Only the
        // auth-response type decides the outcome.
        if (type !== RCON_TYPE.command) return;
        if (responseId === -1) {
          settle(
            rconError(
              'auth_failed',
              `${this.label} rejected the RCON password. Check the server's RCON password setting.`,
            ),
          );
          return;
        }
        if (responseId === id) settle();
      };

      try {
        socket.write(encodeRconPacket({ id, type: RCON_TYPE.auth, body: this.#endpoint.password }));
      } catch (error) {
        settle(
          rconError(
            'unreachable',
            `Could not write to RCON on ${this.label}.`,
            this.#endpoint.relay ? undefined : error,
          ),
        );
      }
    });
  }

  private onData(chunk: Buffer): void {
    try {
      this.reader.read(chunk, (frame, start, end) => {
        const id = frame.readInt32LE(start + 4);
        if (this.authHandler) {
          this.authHandler(id, frame.readInt32LE(start + 8));
          return;
        }

        // Ignore late replies to a command that already timed out.
        const pending = this.pending;
        if (!pending) return;
        if (id === pending.sentinelId) {
          clearTimeout(pending.timer);
          this.pending = null;
          pending.resolve(pending.body?.toString('utf8', 0, pending.bytes) ?? '');
          return;
        }
        if (id !== pending.commandId) return;

        const from = start + HEADER_BYTES;
        const to = end - TERMINATOR_BYTES;
        const total = pending.bytes + (to - from);
        if (total > MAX_RESPONSE_BYTES) {
          throw rconError(
            'protocol_error',
            this.label + ' returned more output than Platter will read.',
          );
        }
        // Count wire bytes, even for UTF-8 text spanning packets. Keep
        // one bounded buffer so empty or tiny packets cost no per-item storage.
        if (!pending.body || pending.body.length < total) {
          const capacity = Math.min(
            MAX_RESPONSE_BYTES,
            Math.max(total, 2 * (pending.body?.length ?? 0)),
          );
          const next = Buffer.alloc(capacity);
          pending.body?.copy(next, 0, 0, pending.bytes);
          pending.body = next;
        }
        frame.copy(pending.body, pending.bytes, from, to);
        pending.bytes = total;
      });
    } catch (error) {
      this.fail(error);
    }
  }

  /** Fails whatever is in flight and drops the socket, so the next command reconnects. */
  private fail(error: unknown): void {
    const pending = this.pending;
    const handshakeReject = this.handshakeReject;
    this.pending = null;
    this.authHandler = null;
    this.handshakeReject = null;
    this.teardown();

    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    if (handshakeReject) handshakeReject(error);
  }

  private teardown(): void {
    const socket = this.socket;
    this.socket = null;
    this.authed = false;
    this.reader.reset();
    // A relay needs its own close handlers to dispose the Docker attachment.
    // Our listeners ignore retired streams, including a late DNS/write error.
    this.relayController?.abort();
    this.relayController = null;
    socket?.destroy();
  }

  /** Idempotent. Anything in flight is rejected rather than left hanging forever. */
  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fail(rconError('offline', 'The RCON connection was closed.'));
  }
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

/**
 * One connection per server, reused.
 *
 * Every RCON handshake is a TCP connect plus an authentication round trip, and the console
 * page, the player list and the stats sampler all want to talk to the same server seconds
 * apart. Reconnecting for each would triple the latency of every action and leave the game
 * server logging a connection storm.
 */

const IDLE_TIMEOUT_MS = 5 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const MAX_POOLED_CONNECTIONS = 64;

/** Backoff after a failed connect, so a UI polling a down server does not hammer it. */
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** A wrong password will not fix itself; retrying it every second only fills the log. */
const AUTH_FAILURE_COOLDOWN_MS = 60_000;

interface PoolEntry {
  connection: RconConnection;
  failures: number;
  /** Epoch ms before which a new connect attempt is refused outright. */
  blockedUntil: number;
  lastError: PlatterError | null;
}

const pool = new Map<string, PoolEntry>();
let sweeper: NodeJS.Timeout | null = null;

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const cutoff = Date.now() - IDLE_TIMEOUT_MS;
    for (const [key, entry] of pool) {
      if (entry.connection.busy || entry.connection.lastUsedAt > cutoff) continue;
      entry.connection.close();
      pool.delete(key);
    }
    if (pool.size === 0) stopSweeper();
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();
}

function stopSweeper(): void {
  if (!sweeper) return;
  clearInterval(sweeper);
  sweeper = null;
}

function evictOldest(): void {
  let oldestKey: string | null = null;
  let oldest = Number.POSITIVE_INFINITY;
  for (const [key, entry] of pool) {
    if (!entry.connection.busy && entry.connection.lastUsedAt < oldest) {
      oldest = entry.connection.lastUsedAt;
      oldestKey = key;
    }
  }
  if (oldestKey === null) {
    throw new PlatterError(
      'rate_limited',
      'All RCON connections are busy. This command was not sent. Try again shortly.',
    );
  }
  pool.get(oldestKey)?.connection.close();
  pool.delete(oldestKey);
}

function backoffFor(failures: number, reason: RconFailure): number {
  if (reason === 'auth_failed') return AUTH_FAILURE_COOLDOWN_MS;
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  // Full jitter, for the same reason `lib/async.ts` uses it: a node coming back should not
  // be met by every server's poller at the same instant.
  return Math.round(Math.random() * ceiling);
}

export interface RconCommandOptions extends RconConnectionOptions {
  /** Pool key. The server id, so one server keeps one connection across endpoint reads. */
  key: string;
}

/**
 * Runs a command against a pooled connection, opening or replacing it as needed.
 *
 * A connection that has just failed is not retried until its backoff expires; the caller
 * gets the original failure straight away instead of waiting out another connect timeout.
 */
export async function rconCommand(
  endpoint: RconEndpoint,
  line: string,
  options: RconCommandOptions,
): Promise<string> {
  const { key } = options;
  let entry = pool.get(key);

  if (!entry || !entry.connection.matches(endpoint)) {
    // Reject an oversized line before it can evict a session or retire
    // work accepted under the previous settings.
    commandBytes(line);
    if (entry) {
      entry.connection.close();
      pool.delete(key);
    }
    if (pool.size >= MAX_POOLED_CONNECTIONS) evictOldest();
    entry = {
      connection: new RconConnection(endpoint, { label: options.label, logger: options.logger }),
      failures: 0,
      blockedUntil: 0,
      lastError: null,
    };
    pool.set(key, entry);
    startSweeper();
  } else if (!entry.connection.connected && entry.blockedUntil > Date.now() && entry.lastError) {
    throw entry.lastError;
  }

  try {
    const output = await entry.connection.command(line, options);
    entry.failures = 0;
    entry.blockedUntil = 0;
    entry.lastError = null;
    return output;
  } catch (error) {
    const reason = rconFailureOf(error);
    // Every command in a disconnected burst shares the same failure.
    // Record one backoff and never mutate a replacement connection.
    if (
      reason !== null &&
      error instanceof PlatterError &&
      !(error instanceof CommandError) &&
      pool.get(key) === entry &&
      error !== entry.lastError
    ) {
      entry.failures += 1;
      entry.blockedUntil = Date.now() + backoffFor(entry.failures, reason);
      entry.lastError = error;
    }
    throw error;
  }
}

/** Called when a server stops or is deleted; without it the pool holds a dead socket. */
export function closeRcon(key: string): void {
  const entry = pool.get(key);
  if (!entry) return;
  entry.connection.close();
  pool.delete(key);
  if (pool.size === 0) stopSweeper();
}

/** Shutdown, and the reset every test needs so pooled state does not cross files. */
export function closeAllRcon(): void {
  for (const entry of pool.values()) entry.connection.close();
  pool.clear();
  stopSweeper();
}

export function pooledRconCount(): number {
  return pool.size;
}
