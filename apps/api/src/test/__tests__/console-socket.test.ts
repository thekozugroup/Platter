import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WS_CLOSE, LIMITS, PlatterError, type ServerMessage } from '@platter/shared';
import { Deferred } from '../../lib/async.js';
import { getLogHub, resetLogHubs } from '../../orchestration/log-buffer.js';
import authPlugin from '../../plugins/auth.js';
import consoleRoutes from '../../routes/console.js';
import { websocketConnections } from '../../services/metrics.js';
import * as lifecycle from '../../services/lifecycle.js';
import * as servers from '../../services/servers.js';
import { prisma } from '../../db.js';
import { closeTestHarness, createTestUser, ensureTestNode, resetDatabase } from '../helpers.js';

/**
 * The console handshake, over a real socket.
 *
 * The regression: `handleAuth` awaits three times — token verification, access resolution,
 * the log stream — and never re-checked whether the peer had gone in the meantime. `close`
 * runs `shutdown`, which releases what has been taken *so far*; the handshake then resumed
 * and took more. The per-user connection counter was incremented after `shutdown` had
 * already declined to decrement it, so a handful of flaky handshakes locked the user out of
 * every console in the installation with `4429 too many open consoles`.
 */

let app: FastifyInstance;
let baseUrl: string;
let token: string;
let serverId: string;

beforeAll(async () => {
  await resetDatabase();
  // Register directly so tests can observe both ends of a real connection.
  app = Fastify();
  await app.register(authPlugin);
  await consoleRoutes(app, {});
  // A real port: `app.inject` cannot upgrade a connection.
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (typeof address === 'string' || address === null) throw new Error('expected a TCP address');
  baseUrl = `ws://127.0.0.1:${address.port}`;

  const nodeId = await ensureTestNode();
  const owner = await createTestUser('owner');
  token = owner.accessToken;
  serverId = 'srv_console_test';
  await prisma.server.create({
    data: {
      id: serverId,
      name: 'Console Test',
      blueprintKey: 'minecraft-java',
      nodeId,
      ownerId: owner.id,
      status: 'offline',
      memoryMb: 1024,
      diskMb: 2048,
      cpuCores: 0,
    },
  });
});

afterAll(async () => {
  await app.close();
  await resetDatabase();
  await closeTestHarness();
});

function open(): WebSocket {
  return new WebSocket(`${baseUrl}/ws/servers/${serverId}/console`);
}

/** Sends the auth frame and drops the socket in the same tick — an aborted handshake. */
async function abortedHandshake(): Promise<void> {
  const socket = open();
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('socket errored')), { once: true });
  });
  socket.send(JSON.stringify({ type: 'auth', token }));
  socket.close();
  await new Promise<void>((resolve) => {
    socket.addEventListener('close', () => resolve(), { once: true });
  });
}

describe('console socket handshake', () => {
  it('does not burn a connection slot when the peer goes away mid-handshake', async () => {
    // Comfortably past MAX_SOCKETS_PER_USER (8): not every abort lands inside an await,
    // so the count is deliberately generous rather than exactly eight.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await abortedHandshake();
    }

    const socket = open();
    const outcome = await new Promise<{ ready: boolean; code: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer from the console socket')), 5000);
      socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
      socket.addEventListener('message', (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as { type: string };
        if (message.type !== 'ready') return;
        clearTimeout(timer);
        resolve({ ready: true, code: 0 });
        socket.close();
      });
      socket.addEventListener('close', (event: CloseEvent) => {
        clearTimeout(timer);
        resolve({ ready: false, code: event.code });
      });
    });

    expect(outcome.code).not.toBe(WS_CLOSE.tooManyConnections);
    expect(outcome.ready).toBe(true);
  });
});

const wait = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { timeout: 5000, interval: 10 });

async function viewer(accessToken = token) {
  const previous = new Set(app.websocketServer.clients);
  const frames: ServerMessage[] = [];
  const client = open();
  client.addEventListener('message', (event) =>
    frames.push(JSON.parse(String(event.data)) as ServerMessage),
  );
  await new Promise<void>((resolve, reject) => {
    client.addEventListener('open', () => resolve(), { once: true });
    client.addEventListener('error', () => reject(new Error('socket errored')));
  });
  const peer = [...app.websocketServer.clients].find((current) => !previous.has(current));
  if (!peer) throw new Error('missing console transport');
  const authenticate = () => client.send(JSON.stringify({ type: 'auth', token: accessToken }));
  const ready = async () => {
    authenticate();
    await wait(() => expect(frames.some((f) => f.type === 'logs')).toBe(true));
  };
  return { client, peer, frames, authenticate, ready };
}

afterEach(async () => {
  for (const peer of app.websocketServer.clients) peer.terminate();
  await wait(() => expect(app.websocketServer.clients.size).toBe(0));
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetLogHubs();
});

async function writer(label: string) {
  const member = await createTestUser('member');
  const row = await prisma.serverSubuser.create({
    data: {
      id: 'sub_live_' + label,
      userId: member.id,
      serverId,
      permissions: JSON.stringify(['server.view', 'console.read', 'console.write']),
    },
  });
  const connection = await viewer(member.accessToken);
  await connection.ready();
  return { member, row, ...connection };
}

function closeCode(socket: WebSocket) {
  return new Promise<number>((resolve) =>
    socket.addEventListener('close', (event) => resolve(event.code), { once: true }),
  );
}

describe('live console permissions', () => {
  it('closes the signed-out session immediately while another device keeps receiving logs', async () => {
    const admin = await createTestUser('admin');
    const first = await viewer(admin.accessToken);
    await first.ready();
    const login = await app.issueRefreshToken(admin);
    const second = await viewer(app.issueAccessToken(admin, login.familyId));
    await second.ready();
    const hub = getLogHub(serverId);
    expect(hub.subscriberCount).toBe(2);
    const closed = closeCode(second.client);
    const rotated = await app.rotateRefreshToken(login.token);
    expect(hub.subscriberCount).toBe(2);
    await app.revokeRefreshToken(rotated.token);
    expect(await closed).toBe(WS_CLOSE.accessChanged);
    expect(hub.subscriberCount).toBe(1);
    hub.system('only a signed-in browser can read this');
    await wait(() => expect(JSON.stringify(first.frames)).toContain('only a signed-in browser'));
    expect(JSON.stringify(second.frames)).not.toContain('only a signed-in browser');
  });

  it('unsubscribes the changed grant immediately, leaves other viewers alone and refreshes write access', async () => {
    const owner = await viewer();
    await owner.ready();
    const { member, row, client, frames } = await writer('access');
    const hub = getLogHub(serverId);
    const closed = closeCode(client);
    app.consoleGrants.changed(member.id, 'other');
    app.consoleGrants.changed('another-user', serverId);
    expect(hub.subscriberCount).toBe(2);
    await prisma.serverSubuser.update({
      where: { id: row.id },
      data: { permissions: '["server.view","console.read"]' },
    });
    app.consoleGrants.changed(member.id, serverId);
    expect(hub.subscriberCount).toBe(1);
    hub.system('only active subscriptions');
    expect(await closed).toBe(WS_CLOSE.accessChanged);
    await wait(() => expect(JSON.stringify(owner.frames)).toContain('only active subscriptions'));
    expect(JSON.stringify(frames)).not.toContain('only active subscriptions');
    const reconnected = await viewer(member.accessToken);
    await reconnected.ready();
    expect(reconnected.frames[0]).toMatchObject({ type: 'ready', canWrite: false });
    const changed = closeCode(reconnected.client);
    app.consoleGrants.changed(member.id);
    expect(await changed).toBe(WS_CLOSE.accessChanged);
    expect(hub.subscriberCount).toBe(1);
  });
  it.each(['removed', 'read-only', 'suspended'])(
    'rechecks a %s account before dispatch even if another panel made the change',
    async (kind) => {
      const { member, row, client } = await writer(kind);
      const command = vi.spyOn(lifecycle, 'sendCommand');
      const closed = closeCode(client);
      if (kind === 'suspended')
        await prisma.user.update({ where: { id: member.id }, data: { suspended: true } });
      else if (kind === 'read-only')
        await prisma.serverSubuser.update({
          where: { id: row.id },
          data: { permissions: '["server.view","console.read"]' },
        });
      else await prisma.serverSubuser.delete({ where: { id: row.id } });
      client.send(JSON.stringify({ type: 'command', command: 'say no' }));
      expect(await closed).toBe(kind === 'read-only' ? WS_CLOSE.accessChanged : WS_CLOSE.gone);
      expect(command).not.toHaveBeenCalled();
    },
  );

  it('rejects a demoted administrator still holding a valid JWT', async () => {
    const admin = await createTestUser('admin');
    const { client, ready } = await viewer(admin.accessToken);
    await ready();
    const closed = closeCode(client);
    const command = vi.spyOn(lifecycle, 'sendCommand');
    await prisma.user.update({ where: { id: admin.id }, data: { role: 'member' } });
    client.send(JSON.stringify({ type: 'command', command: 'say hello' }));
    expect(await closed).toBe(WS_CLOSE.gone);
    expect(command).not.toHaveBeenCalled();
  });

  it('retains logs but only polls resources with server.view', async () => {
    const member = await createTestUser('member');
    const row = await prisma.serverSubuser.create({
      data: {
        id: 'sub_stats_only',
        serverId,
        userId: member.id,
        permissions: '["console.read"]',
      },
    });
    const stats = vi.spyOn(servers, 'getServerStats');
    const grants = vi.spyOn(prisma.serverSubuser, 'findUnique');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { ready, frames } = await viewer(member.accessToken);
    await ready();
    await wait(() => expect(grants.mock.calls.length).toBeGreaterThanOrEqual(2));
    getLogHub(serverId).emitStatus('running', null);
    await wait(() => expect(frames.some((f) => f.type === 'status')).toBe(true));
    expect(stats).not.toHaveBeenCalled();
    await prisma.serverSubuser.update({
      where: { id: row.id },
      data: { permissions: '["console.read","server.view"]' },
    });
    vi.advanceTimersByTime(6000);
    await wait(() => expect(frames.some((f) => f.type === 'stats')).toBe(true));
  });

  it('withholds a pending reading if server.view is revoked while preserving console access', async () => {
    const hold = new Deferred<void>();
    const original = servers.getServerStats;
    const stats = vi.spyOn(servers, 'getServerStats').mockImplementationOnce(async (s, signal) => {
      const reading = await original(s, signal);
      await hold.promise;
      return reading;
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { row, frames } = await writer('view-change');
      await wait(() => expect(stats).toHaveBeenCalledTimes(1));
      await prisma.serverSubuser.update({
        where: { id: row.id },
        data: { permissions: '["console.read","console.write"]' },
      });
      const grants = vi.spyOn(prisma.serverSubuser, 'findUnique');
      hold.resolve();
      await wait(() => expect(grants).toHaveBeenCalled());
      getLogHub(serverId).emitStatus('running', null);
      await wait(() => expect(frames.some((f) => f.type === 'status')).toBe(true));
      expect(frames.some((f) => f.type === 'stats')).toBe(false);
    } finally {
      hold.resolve();
    }
  });

  it('rechecks readers during a stalled stats request', async () => {
    const hold = new Deferred<void>();
    const original = servers.getServerStats;
    const stats = vi.spyOn(servers, 'getServerStats').mockImplementation(async (s) => {
      await hold.promise;
      return original(s);
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { client, row } = await writer('stats-wait');
      await wait(() => expect(stats).toHaveBeenCalledTimes(1));
      const closed = closeCode(client);
      await prisma.serverSubuser.delete({ where: { id: row.id } });
      vi.advanceTimersByTime(6000);
      expect(await closed).toBe(WS_CLOSE.gone);
      expect(stats).toHaveBeenCalledTimes(1);
      expect(stats.mock.calls[0]?.[1]?.aborted).toBe(true);
    } finally {
      hold.resolve();
    }
  });

  it('expires an idle socket without retaining the raw token', async () => {
    const verified = await app.verifySocketToken(token);
    expect(verified.validUntil).toBeGreaterThan(Date.now());
    expect(JSON.stringify(verified)).not.toContain(token);
    const { client, ready } = await viewer();
    const closed = closeCode(client);
    const actual = app.verifySocketToken.bind(app);
    vi.spyOn(app, 'verifySocketToken').mockImplementation(async (value) => ({
      ...(await actual(value)),
      validUntil: Date.now() + 700,
    }));
    await ready();
    expect(await closed).toBe(WS_CLOSE.unauthorized);
    expect(getLogHub(serverId).subscriberCount).toBe(0);
  });
});

describe('console flow control', () => {
  it('identifies the sequence counter across backlogs, reconnects and panel restarts', async () => {
    const hub = getLogHub(serverId);
    const first = await viewer();
    await first.ready();
    first.client.send(JSON.stringify({ type: 'backlog', lines: 10 }));
    const histories = () => first.frames.filter((frame) => frame.type === 'logs');
    await wait(() => expect(histories()).toHaveLength(2));
    expect(histories().map((history) => history.streamId)).toEqual([hub.streamId, hub.streamId]);
    first.client.close();
    await wait(() => expect(hub.subscriberCount).toBe(0));

    const reconnect = await viewer();
    await reconnect.ready();
    expect(reconnect.frames.find((frame) => frame.type === 'logs')?.streamId).toBe(hub.streamId);
    reconnect.client.close();
    await wait(() => expect(hub.subscriberCount).toBe(0));

    resetLogHubs();
    const restart = await viewer();
    await restart.ready();
    const newId = restart.frames.find((frame) => frame.type === 'logs')?.streamId;
    expect(newId).toEqual(expect.any(String));
    expect(newId).not.toBe(hub.streamId);
  });

  it('delivers the entire worst-case escaped scrollback in one frame', async () => {
    const hub = getLogHub(serverId);
    const content = '\u0001'.repeat(LIMITS.maxConsoleLineLength);
    for (let i = 0; i < LIMITS.consoleScrollback; i++) hub.append({ stream: 'stdout', content });
    const connection = await viewer();
    await connection.ready();
    const frames = connection.frames.filter((frame) => frame.type === 'logs');
    expect(frames.length).toBe(1);
    expect(frames[0]?.lines.length).toBe(LIMITS.consoleScrollback);
    expect(frames[0]?.lines.every((line) => line.content === content)).toBe(true);
  });
  it('evicts a saturated transport without disrupting another viewer or the lifecycle', async () => {
    const hub = getLogHub(serverId);
    const events: string[] = [];
    const release = hub.subscribe((event) => events.push(event.type));
    const slow = await viewer();
    await slow.ready();
    const fast = await viewer();
    await fast.ready();
    expect(hub.subscriberCount).toBe(3);
    vi.spyOn(slow.peer, 'bufferedAmount', 'get').mockReturnValue(8 * 1024 * 1024 - 1024);
    const send = vi.spyOn(slow.peer, 'send');
    hub.append({ stream: 'stdout', content: '€'.repeat(800) });
    hub.emitStatus('running', null);
    expect(send.mock.calls.length).toBe(0);
    expect(hub.subscriberCount).toBe(2);
    expect(events.slice(-2)).toEqual(['line', 'status']);
    await wait(() => expect(slow.client.readyState).toBe(WebSocket.CLOSED));
    slow.peer.emit('error', new Error('late socket failure'));
    expect((await websocketConnections.get()).values[0]?.value).toBe(1);
    await wait(() =>
      expect(fast.frames.some((f) => f.type === 'status' && f.status === 'running')).toBe(true),
    );
    fast.client.close();
    await wait(() => expect(hub.subscriberCount).toBe(1));
    release();
    expect(hub.attached).toBe(false);
  });
  it('never attaches a stream when the subscriber goes away during the database lookup', async () => {
    const hub = getLogHub(serverId);
    const attach = vi.spyOn(hub, 'attach');
    const entered = new Deferred<void>();
    const release = new Deferred<void>();
    const done = new Deferred<void>();
    vi.spyOn(hub, 'hydrate').mockImplementationOnce(async () => {
      const find = prisma.server.findUnique.bind(prisma.server);
      vi.spyOn(prisma.server, 'findUnique').mockImplementationOnce(async (args) => {
        entered.resolve();
        await release.promise;
        const result = await find(args);
        done.resolve();
        return result;
      });
    });
    const connection = await viewer();
    try {
      connection.authenticate();
      await entered.promise;
      connection.client.close();
      await wait(() => expect(hub.subscriberCount).toBe(0));
      release.resolve();
      await done.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(attach.mock.calls.length).toBe(0);
    } finally {
      release.resolve();
    }
  });
  it('has one stats lookup in flight even across several poll intervals', async () => {
    const connection = await viewer();
    const hold = new Deferred<void>();
    const stats = vi.spyOn(servers, 'getServerStats').mockImplementation(async () => {
      await hold.promise;
      throw new Error('test poll complete');
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await connection.ready();
      await wait(() => expect(stats.mock.calls.length).toBe(1));
      vi.advanceTimersByTime(16000);
      await prisma.server.count();
      await new Promise((resolve) => setImmediate(resolve));
      expect(stats.mock.calls.length).toBe(1);
      connection.client.close();
      await wait(() => expect(vi.getTimerCount()).toBe(0));
    } finally {
      hold.resolve();
    }
  });
  it('sends status transitions during hydration without sending log lines twice', async () => {
    const hub = getLogHub(serverId);
    const waiting = new Deferred<void>();
    const resume = new Deferred<void>();
    vi.spyOn(hub, 'hydrate').mockImplementationOnce(async () => {
      waiting.resolve();
      await resume.promise;
    });
    const connection = await viewer();
    connection.authenticate();
    try {
      await waiting.promise;
      hub.system('Installing pack');
      hub.emitStatus('starting', null);
      resume.resolve();
      await wait(() => expect(connection.frames.some((f) => f.type === 'logs')).toBe(true));
      const statuses = connection.frames.filter((f) => f.type === 'status');
      expect(statuses.map((f) => f.status)).toContain('starting');
      const lines = connection.frames.flatMap((f) =>
        f.type === 'logs' ? f.lines : f.type === 'log' ? [f.line] : [],
      );
      expect(lines.filter((line) => line.content === 'Installing pack')).toHaveLength(1);
    } finally {
      resume.resolve();
    }
  });

  it.each(['ready', 'backlog', 'callback'])(
    'releases its subscription and slot on %s write failure',
    async (failure) => {
      const hub = getLogHub(serverId);
      const connection = await viewer();
      const send = connection.peer.send.bind(connection.peer);
      vi.spyOn(connection.peer, 'send').mockImplementation((frame, callback) => {
        const message = JSON.parse(String(frame)) as ServerMessage;
        if (failure === 'ready' && message.type === 'ready') throw new Error('closed');
        if (message.type === 'logs') {
          if (failure === 'backlog') throw new Error('closed');
          if (typeof callback === 'function')
            setImmediate(() => callback(new Error('write failed')));
          return;
        }
        send(frame, callback);
      });
      connection.authenticate();
      await wait(() => expect(connection.client.readyState).toBe(WebSocket.CLOSED));
      expect(hub.subscriberCount).toBe(0);
      expect(hub.attached).toBe(false);
      expect((await websocketConnections.get()).values[0]?.value).toBe(0);
    },
  );

  it('bounds tiny pending writes even when the OS reports an empty buffer', async () => {
    const connection = await viewer();
    await connection.ready();
    let sent = 0;
    vi.spyOn(connection.peer, 'send').mockImplementation(() => {
      sent++;
    });
    const ping = Buffer.from('{"type":"ping"}');
    for (let i = 0; i < 8200; i++) connection.peer.emit('message', ping);
    expect(sent).toBeLessThanOrEqual(8192);
    expect(sent).toBeGreaterThan(8000);
    expect(getLogHub(serverId).subscriberCount).toBe(0);
  });

  it('echoes protocol pings while enforcing the same transport budget', async () => {
    const connection = await viewer();
    await connection.ready();
    const pong = vi.spyOn(connection.peer, 'pong');
    const payload = Buffer.from([0, 255, 7]);
    connection.peer.emit('ping', payload);
    expect(pong).toHaveBeenCalledWith(payload, false, expect.any(Function));
    vi.spyOn(connection.peer, 'bufferedAmount', 'get').mockReturnValue(8 * 1024 * 1024);
    connection.peer.emit('ping', payload);
    expect(pong).toHaveBeenCalledTimes(1);
    expect(getLogHub(serverId).subscriberCount).toBe(0);
    await wait(() => expect(connection.client.readyState).toBe(WebSocket.CLOSED));
  });

  it.each(['owner', 'writer', 'reader'])(
    'keeps a %s connected to logs when a blueprint disables input',
    async (role) => {
      let accessToken = token;
      if (role !== 'owner') {
        const member = await createTestUser('member');
        const permissions = ['server.view', 'console.read'];
        if (role === 'writer') permissions.push('console.write');
        await prisma.serverSubuser.create({
          data: {
            id: 'sub_console_' + role,
            userId: member.id,
            serverId,
            permissions: JSON.stringify(permissions),
          },
        });
        accessToken = member.accessToken;
      }
      await prisma.server.update({ where: { id: serverId }, data: { blueprintKey: 'valheim' } });
      try {
        const command = vi.spyOn(lifecycle, 'sendCommand');
        const connection = await viewer(accessToken);
        await connection.ready();
        expect(connection.frames.find((f) => f.type === 'ready')).toMatchObject({
          canWrite: false,
        });
        connection.client.send(JSON.stringify({ type: 'command', command: 'hello' }));
        await wait(() =>
          expect(connection.frames).toContainEqual(
            expect.objectContaining({ type: 'error', code: 'forbidden' }),
          ),
        );
        expect(command).not.toHaveBeenCalled();
        expect(connection.client.readyState).toBe(WebSocket.OPEN);
        getLogHub(serverId).system('still listening');
        await wait(() => expect(JSON.stringify(connection.frames)).toContain('still listening'));
      } finally {
        await prisma.server.update({
          where: { id: serverId },
          data: { blueprintKey: 'minecraft-java' },
        });
      }
    },
  );

  it('declines excess commands during an outstanding write without closing the viewer', async () => {
    const connection = await viewer();
    await connection.ready();
    const hold = new Deferred<void>();
    const command = vi.spyOn(lifecycle, 'sendCommand').mockImplementation(async () => {
      await hold.promise;
      throw new PlatterError('invalid_state', 'Stopped');
    });
    try {
      for (let i = 0; i < 17; i++)
        connection.peer.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'command', command: 'status ' + i })),
        );
      await wait(() => expect(command).toHaveBeenCalledTimes(1));
      await wait(() =>
        expect(connection.frames.some((f) => f.type === 'error' && f.code === 'rate_limited')).toBe(
          true,
        ),
      );
      expect(connection.client.readyState).toBe(WebSocket.OPEN);
      hold.resolve();
      await wait(() => expect(command).toHaveBeenCalledTimes(16));
      expect(command.mock.calls.map((call) => call[1])).toEqual(
        Array.from({ length: 16 }, (_, i) => 'status ' + i),
      );
    } finally {
      hold.resolve();
    }
  });

  it('discards queued commands after revocation', async () => {
    const { client, member, peer } = await writer('dropped');
    const hold = new Deferred<void>();
    const command = vi.spyOn(lifecycle, 'sendCommand').mockImplementation(() => hold.promise);
    try {
      const frame = Buffer.from('{"type":"command","command":"status"}');
      for (let index = 0; index < 16; index++) peer.emit('message', frame);
      await wait(() => expect(command).toHaveBeenCalledTimes(1));
      const closed = closeCode(client);
      app.consoleGrants.changed(member.id, serverId);
      expect(command.mock.calls[0]?.[3]?.()).toBe(false);
      hold.resolve();
      expect(await closed).toBe(WS_CLOSE.accessChanged);
      await new Promise((resolve) => setImmediate(resolve));
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      hold.resolve();
    }
  });

  it('disconnects a reader when a small write makes no progress for a minute', async () => {
    const connection = await viewer();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    await connection.ready();
    await wait(() => expect(connection.frames.some((f) => f.type === 'stats')).toBe(true));
    vi.spyOn(connection.peer, 'send').mockImplementation(() => {});
    connection.peer.emit('message', Buffer.from('{"type":"ping"}'));
    vi.advanceTimersByTime(58_000);
    expect(connection.client.readyState).toBe(WebSocket.OPEN);
    vi.advanceTimersByTime(8_000);
    await wait(() => expect(connection.client.readyState).toBe(WebSocket.CLOSED));
    expect(getLogHub(serverId).subscriberCount).toBe(0);
  });

  it('takes a single slot and subscription when auth frames arrive together', async () => {
    const connection = await viewer();
    const gate = new Deferred<void>();
    const verify = app.verifySocketToken.bind(app);
    const verification = vi.spyOn(app, 'verifySocketToken').mockImplementation(async (value) => {
      await gate.promise;
      return verify(value);
    });
    connection.authenticate();
    await wait(() => expect(verification.mock.calls.length).toBe(1));
    connection.peer.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token })));
    const count = verification.mock.calls.length;
    gate.resolve();
    await wait(() => expect(connection.frames.some((f) => f.type === 'logs')).toBe(true));
    expect(count).toBe(1);
    expect(getLogHub(serverId).subscriberCount).toBe(1);
    connection.client.close();
    await wait(() => expect(getLogHub(serverId).subscriberCount).toBe(0));
    expect((await websocketConnections.get()).values[0]?.value).toBe(0);
  });
});

it('releases viewers before Fastify closes the transport', async () => {
  const connection = await viewer();
  await connection.ready();
  const end = new Deferred<number>();
  connection.client.addEventListener('close', (event) => end.resolve(event.code), { once: true });
  await app.close();
  expect(await end.promise).toBe(WS_CLOSE.shuttingDown);
  expect(getLogHub(serverId).subscriberCount).toBe(0);
  expect((await websocketConnections.get()).values[0]?.value).toBe(0);
});
