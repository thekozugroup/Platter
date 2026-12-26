import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from '@fastify/websocket';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  LIMITS,
  PlatterError,
  WS_CLOSE,
  WS_PATH,
  clientMessageSchema,
  roleAtLeast,
  type Blueprint,
  type ServerMessage,
  type ServerStatus,
} from '@platter/shared';
import { prisma } from '../db.js';
import { Deferred } from '../lib/async.js';
import { redactCommand } from '../lib/redact.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { getDriverForNode } from '../orchestration/registry.js';
import { parseServerPermissions, presentStatus, getServerStats } from '../services/servers.js';
import { recordAudit } from '../services/audit.js';
import { getBlueprint, supportsConsoleInput } from '../services/blueprints.js';
import { sendCommand } from '../services/lifecycle.js';
import { websocketConnections } from '../services/metrics.js';
import { loadAuthUser, type ServerRecord, type BrowserAuth } from '../plugins/auth.js';

/**
 * The console socket: one connection per open console, carrying scrollback, live output,
 * status transitions and periodic stats.
 *
 * The design decision that matters is that this owns no state about the server. Everything
 * it sends comes from the server's `LogHub`, which is also what the lifecycle writes
 * through — so a status frame and the log line announcing it can never disagree, and N
 * open consoles still cost exactly one `docker logs` stream.
 *
 * Authentication happens in the first frame rather than the URL. A `?token=` would be
 * written verbatim into every proxy access log and the browser's history; the socket is
 * already open by then, so a close code can say precisely what was wrong.
 */

/** How long a socket may stay unauthenticated before it is closed. */
const AUTH_TIMEOUT_MS = 10_000;

/**
 * How much scrollback a console is handed when it opens.
 *
 * The whole ring, not a slice of it. This used to be 200 against a 500-line ring, so the
 * oldest 300 lines Platter was holding could not be reached from the interface at all —
 * and the start of a boot, which is where the cause of a failed one is written, is exactly
 * the part that falls off the top.
 */
const BACKLOG_LINES = LIMITS.consoleScrollback;

/** Stats are a poll against the driver, so this is a compromise between a live-looking
 * graph and a container inspection every second for every open tab. */
const STATS_INTERVAL_MS = 5_000;

/**
 * Per-principal cap. Each socket holds a hub subscription and a stats timer, and a client
 * with a reconnect bug would otherwise accumulate them until the process dies.
 */
const MAX_SOCKETS_PER_USER = 8;

/**
 * Sockets that have not authenticated yet, across the whole process.
 *
 * The per-user cap cannot apply before there is a user, so until this existed the only
 * bound on unauthenticated sockets was the IP rate limit — and each one holds a live
 * connection and a timer for ten seconds. This is deliberately generous compared with the
 * per-user cap: it is a ceiling on abuse, not a limit anybody legitimate should meet.
 */
const MAX_PENDING_SOCKETS = 64;

/** Frames a client may send before authenticating (just the one). */
const MAX_FRAME_BYTES = 8 * 1024;

// JSON can escape each UTF-16 code unit as six bytes. A full 500 × 2,000
// scrollback still fits in one frame, with room for simultaneous live output.
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const FRAME_HEADER_BYTES = 10; // Largest unmasked server WebSocket header.
// Even tiny pongs retain a pending write and callback until the transport drains.
const MAX_PENDING_WRITES = 8192;
// Match the browser's pong deadline. Even an otherwise quiet server must
// eventually release a transport that has stopped accepting all output.
const WRITE_STALL_MS = 60_000;
const MAX_PENDING_COMMANDS = 16;

const openSockets = new Map<string, number>();
let pendingSockets = 0;

function countSocket(userId: string, delta: 1 | -1): number {
  const next = (openSockets.get(userId) ?? 0) + delta;
  if (next <= 0) openSockets.delete(userId);
  else openSockets.set(userId, next);
  websocketConnections.set([...openSockets.values()].reduce((total, n) => total + n, 0));
  return next;
}

interface ConsoleAccess {
  server: ServerRecord;
  status: ServerStatus;
  canWrite: boolean;
  canViewStats: boolean;
}

/**
 * Resolves what this principal may do with this server's console.
 *
 * Returns null for "no relationship at all", which the caller turns into `gone` rather
 * than `forbidden` — the same reasoning as `requireServerAccess`: a distinct code would
 * confirm that a server with that id exists.
 */
async function resolveAccess(
  serverId: string,
  auth: BrowserAuth,
  log: FastifyRequest['log'],
): Promise<ConsoleAccess | null> {
  const userId = auth.user.id;
  const [server, user] = await Promise.all([
    prisma.server.findUnique({ where: { id: serverId } }),
    loadAuthUser(userId, auth.familyId),
  ]);
  if (!server || !user || user.suspended) return null;

  const status = presentStatus(server);
  const acceptsInput = supportsConsoleInput(server.blueprintKey);
  if (roleAtLeast(user.role, 'admin') || server.ownerId === userId) {
    return { server, status, canViewStats: true, canWrite: acceptsInput };
  }

  const subuser = await prisma.serverSubuser.findUnique({
    where: { serverId_userId: { serverId, userId } },
    select: { permissions: true },
  });
  if (!subuser) return null;

  const granted = parseServerPermissions(subuser.permissions, serverId, log);
  if (!granted.includes('console.read')) return null;
  return {
    server,
    status,
    canViewStats: granted.includes('server.view'),
    canWrite: acceptsInput && granted.includes('console.write'),
  };
}

const consoleRoutes: FastifyPluginAsync = async (fastify) => {
  // Release subscriptions and timers before the WebSocket plugin begins
  // waiting for its close handshakes. A stalled reader may never acknowledge.
  const connections = new Set<() => void>();
  fastify.addHook('preClose', async () => {
    for (const stop of connections) stop();
  });
  await fastify.register(fastifyWebsocket, {
    // Route protocol pongs through the same budget as application frames.
    options: { maxPayload: MAX_FRAME_BYTES, autoPong: false },
  });

  fastify.get(WS_PATH, { websocket: true, schema: { hide: true } }, (socket, request) => {
    runConsole(socket, request);
  });

  function runConsole(socket: WebSocket, request: FastifyRequest): void {
    const { serverId } = request.params as { serverId?: string };
    const log = request.log;

    let authed: BrowserAuth | null = null;
    let unwatch: (() => void) | undefined;
    let expiry: NodeJS.Timeout | undefined;
    let authStarted = false;
    let writes = 0;
    let pendingBytes = 0;
    let writeProgressAt = 0;
    let commands = 0;
    let lastCommand = Promise.resolve();
    let canWrite = false;
    let unsubscribe: (() => void) | null = null;
    let statsTimer: NodeJS.Timeout | null = null;
    const session = new AbortController();
    let closed = false;
    /** Cleared exactly once, by whichever happens first: authenticating, or shutdown. */
    let counted = true;

    const stop = () => shutdown(WS_CLOSE.shuttingDown, 'server shutting down');

    /** Every exit path funnels through here, so no listener or timer outlives the socket. */
    const shutdown = (code?: number, reason?: string): void => {
      if (closed) return;
      closed = true;
      session.abort();
      connections.delete(stop);
      unwatch?.();
      clearTimeout(expiry);
      clearTimeout(authTimer);
      socket.off('message', onMessage);
      socket.off('ping', send);
      if (counted) {
        counted = false;
        pendingSockets -= 1;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (statsTimer) {
        clearInterval(statsTimer);
        statsTimer = null;
      }
      if (authed) countSocket(authed.user.id, -1);
      if (code !== undefined) {
        // ws normally allows 30 seconds for a close handshake. Keep stalled
        // clients inside the panel's shutdown grace period.
        const timeout = setTimeout(() => socket.terminate(), 2_000);
        timeout.unref();
        socket.once('close', () => clearTimeout(timeout));
        socket.close(code, reason);
      }
    };

    const authTimer = setTimeout(() => {
      if (!authed) shutdown(WS_CLOSE.authTimeout, 'authentication timed out');
    }, AUTH_TIMEOUT_MS);
    authTimer.unref();

    // A graceful close would queue behind the same blocked writes. Discard
    // this transport only, so the client reconnects and replays the hub.
    const abort = (): void => {
      if (closed) return;
      shutdown();
      socket.terminate();
    };

    socket.once('close', () => shutdown());
    socket.on('error', (error: Error) => {
      log.debug({ err: error, serverId }, 'console socket errored');
      abort();
    });
    pendingSockets += 1;
    if (pendingSockets > MAX_PENDING_SOCKETS) {
      shutdown(WS_CLOSE.tooManyConnections, 'too many connections');
      return;
    }
    connections.add(stop);

    // No bearer token is retained. Enforce expiry both while idle and when
    // an active producer runs before a delayed timer callback.
    function grantActive(): boolean {
      if (closed) return false;
      if (authed && Date.now() >= authed.validUntil) {
        shutdown(WS_CLOSE.unauthorized, 'access token expired');
        return false;
      }
      return true;
    }

    function scheduleExpiry(): void {
      if (!grantActive() || !authed) return;
      expiry = setTimeout(scheduleExpiry, Math.min(2_147_483_647, authed.validUntil - Date.now()));
      expiry.unref();
    }

    function send(message: ServerMessage | Buffer): void {
      if (!grantActive()) return;
      if (socket.readyState !== socket.OPEN) return shutdown();
      // Pending callbacks can temporarily outlive the socket's writable
      // buffer. Count their reservations, without charging a write twice.
      const buffered = Math.max(socket.bufferedAmount, pendingBytes);
      if (buffered >= MAX_BUFFERED_BYTES || writes >= MAX_PENDING_WRITES) return abort();
      try {
        const frame = Buffer.isBuffer(message) ? message : JSON.stringify(message);
        const size = Buffer.byteLength(frame) + FRAME_HEADER_BYTES;
        if (buffered + size > MAX_BUFFERED_BYTES) return abort();
        if (writes === 0) writeProgressAt = performance.now();
        writes += 1;
        pendingBytes += size;
        const done = (error?: Error) => {
          pendingBytes -= size;
          writes -= 1;
          if (writes > 0) writeProgressAt = performance.now();
          if (error) abort();
        };
        if (typeof frame === 'string') socket.send(frame, done);
        else socket.pong(frame, false, done);
      } catch {
        abort();
      }
    }

    // ---------------------------------------------------------------------
    // Frames
    // ---------------------------------------------------------------------

    /**
     * Every `await` below is a window in which the peer can vanish.
     *
     * `shutdown` runs on close, and it releases exactly what has been taken *so far* — so a
     * handshake that resumes afterwards and carries on taking things leaks them permanently:
     * the connection counter is incremented after `shutdown` already declined to decrement
     * it (eight aborted handshakes and the user cannot open a console anywhere), and a stats
     * interval assigned after `shutdown` cleared it queries the database every five seconds
     * for the life of the process. Re-checking `closed` after each await is what makes
     * "shutdown released everything" true.
     */
    const handleAuth = async (token: string): Promise<void> => {
      if (authStarted || closed) return;
      authStarted = true; // Reserve this handshake before the first asynchronous check.

      let context: BrowserAuth;
      try {
        context = await fastify.verifySocketToken(token);
      } catch {
        shutdown(WS_CLOSE.unauthorized, 'invalid token');
        return;
      }
      if (closed) return;

      if (typeof serverId !== 'string' || serverId.length === 0) {
        shutdown(WS_CLOSE.gone, 'no such server');
        return;
      }

      const accessChanged = () => shutdown(WS_CLOSE.accessChanged, 'console access changed');
      unwatch = fastify.consoleGrants.watch(
        context.user.id,
        serverId,
        context.familyId,
        accessChanged,
      );
      const access = await resolveAccess(serverId, context, log);
      if (closed) return;
      if (!access) {
        shutdown(WS_CLOSE.gone, 'no such server');
        return;
      }

      if ((openSockets.get(context.user.id) ?? 0) >= MAX_SOCKETS_PER_USER) {
        shutdown(WS_CLOSE.tooManyConnections, 'too many open consoles');
        return;
      }

      authed = context;
      canWrite = access.canWrite;
      // Off the pending ledger and onto the per-user one, in that order and exactly once —
      // `shutdown` decrements whichever the socket is currently counted against.
      if (counted) {
        counted = false;
        pendingSockets -= 1;
      }
      countSocket(context.user.id, 1);
      clearTimeout(authTimer);
      scheduleExpiry();

      send({ type: 'ready', serverId, status: access.status, canWrite: access.canWrite });

      if (closed) return;
      const hub = getLogHub(serverId);

      // Status changes during hydration must reach the client too. Lines
      // already enter the ring, so deliver them only in the initial backlog.
      let live = false;
      unsubscribe = hub.subscribe((event) => {
        if (event.type === 'line' && live) send({ type: 'log', line: event.line });
        else if (event.type === 'status') {
          send({ type: 'status', status: event.status, exitCode: event.exitCode });
        }
      });
      await hydrateHistory(serverId, hub, log);
      if (closed) return;
      send({ type: 'logs', streamId: hub.streamId, lines: hub.backlog(BACKLOG_LINES) });
      if (closed) return;
      live = true;

      await attachStream(serverId, hub, log, () => !closed);
      if (closed) return;

      let checking = false;
      let polling = false;
      const pushStats = async (): Promise<void> => {
        if (!grantActive()) return;
        if (writes > 0 && performance.now() - writeProgressAt >= WRITE_STALL_MS) return abort();
        // A slow Docker stats call must not postpone the next access check.
        if (checking) return;
        checking = true;
        let current: ConsoleAccess | null;
        try {
          current = await resolveAccess(serverId, context, log);
        } catch {
          return accessChanged();
        } finally {
          checking = false;
        }
        if (!grantActive()) return;
        if (!current) return shutdown(WS_CLOSE.gone, 'no such server');
        if (current.canWrite !== canWrite) return accessChanged();
        if (polling || !current.canViewStats) return;
        polling = true;
        try {
          const stats = await getServerStats(current.server, session.signal);
          if (!grantActive()) return;
          // A live read can take most of an interval. Preserve a console-only
          // grant while suppressing stats if access or the process changed.
          const latest = await resolveAccess(serverId, context, log);
          if (!grantActive()) return;
          if (!latest) return shutdown(WS_CLOSE.gone, 'no such server');
          if (latest.canWrite !== canWrite) return accessChanged();
          if (
            !latest.canViewStats ||
            latest.status !== current.status ||
            latest.server.nodeId !== current.server.nodeId ||
            latest.server.containerId !== current.server.containerId ||
            latest.server.startedAt?.getTime() !== current.server.startedAt?.getTime()
          )
            return;
          send({ type: 'stats', stats });
        } catch (error) {
          log.debug({ err: error, serverId }, 'console stats poll failed');
        } finally {
          polling = false;
        }
      };
      statsTimer = setInterval(() => void pushStats(), STATS_INTERVAL_MS);
      statsTimer.unref();
      void pushStats();
    };

    const handleCommand = async (command: string): Promise<void> => {
      if (!authed || typeof serverId !== 'string') return;
      if (!canWrite) {
        send({ type: 'error', code: 'forbidden', message: 'This console is read-only.' });
        return;
      }

      if (commands >= MAX_PENDING_COMMANDS) {
        send({
          type: 'error',
          code: 'rate_limited',
          message: 'Wait for pending commands to finish.',
        });
        return;
      }
      // Reserve a bounded slot before any I/O. Resolve grants and dispatch in
      // receive order, so concurrent database reads cannot reorder commands.
      const previous = lastCommand;
      const done = new Deferred<void>();
      lastCommand = done.promise;
      commands += 1;
      try {
        await previous;
        if (!grantActive()) return;
        const current = await resolveAccess(serverId, authed, log);
        if (!grantActive()) return;
        if (!current) return shutdown(WS_CLOSE.gone, 'no such server');
        if (!current.canWrite) return shutdown(WS_CLOSE.accessChanged, 'console access changed');
        await sendCommand(serverId, command, authed.user.id, grantActive);
        await recordAudit({
          action: 'server.command',
          actorId: authed.user.id,
          actorName: authed.user.displayName,
          targetType: 'server',
          targetId: serverId,
          metadata: { command: redactCommand(command), via: 'websocket' },
          logger: log,
        });
      } catch (error) {
        // Non-fatal by design: a command sent to a stopped server is a mistake to report,
        // not a reason to drop a console the operator is reading.
        const platter = error instanceof PlatterError ? error : null;
        send({
          type: 'error',
          code: platter?.code ?? 'internal_error',
          message: platter?.message ?? 'That command could not be sent.',
        });
        if (!platter) log.error({ err: error, serverId }, 'console command failed');
      } finally {
        commands -= 1;
        done.resolve();
      }
    };

    function onMessage(raw: Buffer | ArrayBuffer | Buffer[]): void {
      if (closed) return;
      void (async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString());
        } catch {
          send({ type: 'error', code: 'bad_request', message: 'That frame was not valid JSON.' });
          return;
        }

        const result = clientMessageSchema.safeParse(parsed);
        if (!result.success) {
          send({
            type: 'error',
            code: 'validation_failed',
            message: 'That frame was not understood.',
          });
          return;
        }
        const message = result.data;

        // Everything except `auth` requires an authenticated socket. Silently ignoring
        // them keeps an unauthenticated peer from probing which servers exist.
        if (message.type !== 'auth' && !authed) return;

        switch (message.type) {
          case 'auth':
            await handleAuth(message.token);
            return;
          case 'command':
            await handleCommand(message.command);
            return;
          case 'backlog':
            if (typeof serverId === 'string') {
              const hub = getLogHub(serverId);
              send({ type: 'logs', streamId: hub.streamId, lines: hub.backlog(message.lines) });
            }
            return;
          case 'ping':
            send({ type: 'pong' });
            return;
        }
      })().catch((error: unknown) => {
        log.warn({ err: error, serverId }, 'console frame failed');
        abort();
      });
    }
    socket.on('message', onMessage);
    socket.on('ping', send);
  }
};

/**
 * Reads the container's existing output into the hub, once, before anything is sent.
 *
 * Separate from `attachStream` because a hub can be attached and still hold no history:
 * the player tracker opens its stream with `tail: 0` so that replaying a join line does not
 * resurrect a session for somebody who left. A console arriving afterwards found
 * `hub.attached` true, asked for nothing, and showed an empty pane for a server with a full
 * log — which is the bug this pair of functions was split to fix.
 */
async function hydrateHistory(
  serverId: string,
  hub: ReturnType<typeof getLogHub>,
  log: FastifyRequest['log'],
): Promise<void> {
  if (hub.hasHistory) return;
  try {
    const server = await prisma.server.findUnique({
      where: { id: serverId },
      include: { node: true },
    });
    if (!server) return;
    await hub.hydrate(getDriverForNode(server.node));
  } catch (error) {
    log.warn({ err: error, serverId }, 'could not read the console history');
  }
}

/**
 * Opens the live stream, and says so in the console when it cannot.
 *
 * The failure used to go to a `warn` log and nowhere else, so the operator got a console
 * that connected, showed whatever was already there and then never moved again —
 * indistinguishable from a server that had gone quiet. A system line costs one row of
 * scrollback and turns an unexplained silence into a stated one.
 */
async function attachStream(
  serverId: string,
  hub: ReturnType<typeof getLogHub>,
  log: FastifyRequest['log'],
  active: () => boolean,
): Promise<void> {
  if (hub.attached) return;
  try {
    const server = await prisma.server.findUnique({
      where: { id: serverId },
      include: { node: true },
    });
    if (!server || !active()) return;
    const blueprint = await getBlueprintOrNull(server.blueprintKey);
    if (!active()) return;
    hub.attach({ driver: getDriverForNode(server.node), signals: blueprint?.signals });
  } catch (error) {
    if (!active()) return;
    log.warn({ err: error, serverId }, 'could not open a console log stream');
    hub.system(
      `Live output is unavailable: ${error instanceof Error ? error.message : 'unknown error'}. Scrollback above is what Platter already had.`,
    );
  }
}

/** A server whose blueprint file was removed still has a console worth reading; it just
 * loses the ready/crash pattern matching. */
async function getBlueprintOrNull(key: string): Promise<Blueprint | null> {
  try {
    return await getBlueprint(key);
  } catch {
    return null;
  }
}

export default consoleRoutes;
