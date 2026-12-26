import { connect, createServer, type Server as NetServer, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { PlatterError } from '@platter/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RCON_TYPE,
  RconConnection,
  RconPacketReader,
  closeAllRcon,
  closeRcon,
  encodeRconPacket,
  pooledRconCount,
  rconCommand,
  rconFailureOf,
} from '../rcon.js';

/**
 * The multi-packet case is the whole reason this client exists rather than a fifty-line
 * one, so it is tested against a real socket speaking the real framing — not against a
 * stub that hands back a string. The fake server below builds its packets with its own
 * encoder so a bug in `encodeRconPacket` cannot cancel itself out.
 */

/** Deliberately independent of the module under test. */
function frame(id: number, type: number, body: string | Buffer): Buffer {
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const buffer = Buffer.alloc(14 + payload.length);
  buffer.writeInt32LE(10 + payload.length, 0);
  buffer.writeInt32LE(id, 4);
  buffer.writeInt32LE(type, 8);
  payload.copy(buffer, 12);
  return buffer;
}

interface FakeRconOptions {
  password: string;
  holdAuth?: () => void;
  onDisconnect?: () => void;
  intercept?: (socket: Socket, id: number) => boolean;
  respond?: (command: string) => string;
  /** Bytes per response packet. Source caps at 4096; smaller keeps the tests fast. */
  chunkBytes?: number;
  /** Skip the sentinel reply, the way a few modded builds do. */
  ignoreSentinel?: boolean;
}

interface FakeRcon {
  port: number;
  connections: number;
  commands: string[];
  close: () => Promise<void>;
}

async function startFakeRcon(options: FakeRconOptions): Promise<FakeRcon> {
  const chunkBytes = options.chunkBytes ?? 64;
  const state: FakeRcon = {
    port: 0,
    connections: 0,
    commands: [],
    close: async () => undefined,
  };

  const sockets = new Set<Socket>();
  const server: NetServer = createServer((socket) => {
    socket.setNoDelay(true);
    state.connections += 1;
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      options.onDisconnect?.();
    });
    socket.on('error', () => undefined);

    let authed = false;
    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readInt32LE(0);
        if (buffer.length < 4 + length) return;

        const id = buffer.readInt32LE(4);
        const type = buffer.readInt32LE(8);
        const body = buffer.toString('utf8', 12, 4 + length - 2);
        buffer = buffer.subarray(4 + length);

        if (type === RCON_TYPE.auth) {
          if (options.holdAuth) {
            options.holdAuth();
            continue;
          }
          // Source's own sequence: an empty response value, then the verdict.
          socket.write(frame(id, RCON_TYPE.response, ''));
          authed = body === options.password;
          socket.write(frame(authed ? id : -1, RCON_TYPE.command, ''));
          continue;
        }
        if (!authed || options.intercept?.(socket, id)) continue;

        if (type === RCON_TYPE.command) {
          state.commands.push(body);
          const output = Buffer.from(options.respond?.(body) ?? '', 'utf8');
          if (output.length === 0) {
            socket.write(frame(id, RCON_TYPE.response, ''));
            continue;
          }
          for (let offset = 0; offset < output.length; offset += chunkBytes) {
            socket.write(
              frame(id, RCON_TYPE.response, output.subarray(offset, offset + chunkBytes)),
            );
          }
          continue;
        }

        // Anything else is the sentinel. Minecraft answers "Unknown request <hex>".
        if (!options.ignoreSentinel) {
          socket.write(frame(id, RCON_TYPE.response, `Unknown request ${type.toString(16)}`));
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port assigned');
  state.port = address.port;
  state.close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

const servers: FakeRcon[] = [];

async function fakeRcon(options: FakeRconOptions): Promise<FakeRcon> {
  const server = await startFakeRcon(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  closeAllRcon();
  while (servers.length > 0) await servers.pop()?.close();
});

describe('packet framing', () => {
  it('round-trips a packet', () => {
    const encoded = encodeRconPacket({ id: 7, type: RCON_TYPE.command, body: 'whitelist list' });
    const [packet] = new RconPacketReader().push(encoded);

    expect(packet).toEqual({ id: 7, type: RCON_TYPE.command, body: 'whitelist list' });
    // 4 length + 4 id + 4 type + body + 2 terminators.
    expect(encoded).toHaveLength(14 + 'whitelist list'.length);
    expect(encoded.readInt32LE(0)).toBe(10 + 'whitelist list'.length);
  });

  it('round-trips an empty body', () => {
    const [packet] = new RconPacketReader().push(
      encodeRconPacket({ id: -1, type: RCON_TYPE.response, body: '' }),
    );
    expect(packet).toEqual({ id: -1, type: RCON_TYPE.response, body: '' });
  });

  it('round-trips multi-byte UTF-8', () => {
    const body = '§aAlice ✦ joined';
    const [packet] = new RconPacketReader().push(
      encodeRconPacket({ id: 3, type: RCON_TYPE.response, body }),
    );
    expect(packet?.body).toBe(body);
  });

  it('reassembles a packet split across chunk boundaries', () => {
    const reader = new RconPacketReader();
    const encoded = encodeRconPacket({ id: 1, type: RCON_TYPE.response, body: 'hello world' });

    // Split inside the header, then inside the body: both are real TCP outcomes.
    expect(reader.push(encoded.subarray(0, 6))).toHaveLength(0);
    expect(reader.push(encoded.subarray(6, 15))).toHaveLength(0);
    expect(reader.push(encoded.subarray(15))).toEqual([
      { id: 1, type: RCON_TYPE.response, body: 'hello world' },
    ]);
    expect(reader.buffered).toBe(0);
  });

  it('reads several packets out of one chunk and keeps the remainder', () => {
    const reader = new RconPacketReader();
    const first = encodeRconPacket({ id: 1, type: RCON_TYPE.response, body: 'one' });
    const second = encodeRconPacket({ id: 2, type: RCON_TYPE.response, body: 'two' });
    const third = encodeRconPacket({ id: 3, type: RCON_TYPE.response, body: 'three' });

    const packets = reader.push(Buffer.concat([first, second, third.subarray(0, 5)]));
    expect(packets.map((packet) => packet.body)).toEqual(['one', 'two']);
    expect(reader.buffered).toBe(5);
    expect(reader.push(third.subarray(5)).map((packet) => packet.body)).toEqual(['three']);
  });

  it('owns split prefixes and bodies even when the socket reuses its read buffer', () => {
    const reader = new RconPacketReader();
    const response = frame(5, RCON_TYPE.response, 'Test ✦ player');
    for (let split = 1; split < response.length; split++) {
      const prefix = Buffer.from(response.subarray(0, split));
      expect(reader.push(prefix)).toEqual([]);
      expect(reader.buffered).toBe(split);
      prefix.fill(0);
      expect(reader.push(response.subarray(split))).toEqual([
        { id: 5, type: RCON_TYPE.response, body: 'Test ✦ player' },
      ]);
      expect(reader.buffered).toBe(0);
    }
  });

  it('reassembles a maximum-size frame and discards partial state on reset or overflow', () => {
    const reader = new RconPacketReader();
    const body = 'x'.repeat(64 * 1024 - 10);
    const response = frame(42, RCON_TYPE.response, body);
    const packets = [];
    for (let i = 0; i < response.length; i += 128) {
      packets.push(...reader.push(response.subarray(i, i + 128)));
    }
    expect(packets).toEqual([{ id: 42, type: RCON_TYPE.response, body }]);
    reader.push(response.subarray(0, 9));
    reader.reset();
    expect(reader.buffered).toBe(0);
    reader.push(response.subarray(0, 1));
    expect(() => reader.push(Buffer.alloc(256 * 1024))).toThrow(PlatterError);
    expect(reader.buffered).toBe(0);
    const invalid = Buffer.alloc(4);
    invalid.writeInt32LE(64 * 1024 + 1);
    reader.push(invalid.subarray(0, 3));
    expect(() => reader.push(invalid.subarray(3))).toThrow(PlatterError);
    expect(reader.buffered).toBe(0);
    expect(reader.push(frame(1, RCON_TYPE.response, 'ready'))[0]?.body).toBe('ready');
  });

  it('refuses a frame whose declared length is impossible', () => {
    const reader = new RconPacketReader();
    const bogus = Buffer.alloc(16);
    bogus.writeInt32LE(4, 0);
    expect(() => reader.push(bogus)).toThrow(PlatterError);
  });
});

describe('commands', () => {
  it('reassembles a response split across several packets', async () => {
    // 40 lines of a name list: comfortably past one packet at the chunk size above, which
    // is the case a naive client silently truncates.
    const expected = Array.from({ length: 40 }, (_, index) => `Player${index}`).join(', ');
    const server = await fakeRcon({ password: 'secret', respond: () => expected });

    const output = await rconCommand(
      { host: '127.0.0.1', port: server.port, password: 'secret' },
      'list',
      { key: 'srv_multi' },
    );

    expect(output).toBe(expected);
    expect(output.length).toBeGreaterThan(64);
    expect(server.commands).toEqual(['list']);
  });

  it("keeps one command's packets out of the next command's answer", async () => {
    const server = await fakeRcon({
      password: 'secret',
      respond: (command) => `echo:${command}`,
      chunkBytes: 4,
    });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };

    const outputs = await Promise.all([
      rconCommand(endpoint, 'first', { key: 'srv_seq' }),
      rconCommand(endpoint, 'second', { key: 'srv_seq' }),
      rconCommand(endpoint, 'third', { key: 'srv_seq' }),
    ]);

    expect(outputs).toEqual(['echo:first', 'echo:second', 'echo:third']);
    expect(server.commands).toEqual(['first', 'second', 'third']);
  });

  it('returns what arrived when the server never answers the sentinel', async () => {
    const server = await fakeRcon({
      password: 'secret',
      respond: () => 'partial output',
      ignoreSentinel: true,
    });

    const output = await rconCommand(
      { host: '127.0.0.1', port: server.port, password: 'secret' },
      'list',
      { key: 'srv_nosentinel', commandTimeoutMs: 200 },
    );
    expect(output).toBe('partial output');
  });

  it('decodes a Unicode reply split between packets only after reassembly', async () => {
    const output = '§aJörg ✦ 🚀';
    const server = await fakeRcon({ password: 'secret', chunkBytes: 1, respond: () => output });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    expect(await rconCommand(endpoint, 'list', { key: 'srv_unicode' })).toBe(output);
  });

  it('enforces the response limit in wire bytes and can reconnect after overflow', async () => {
    const maximum = 'é'.repeat(512 * 1024);
    const server = await fakeRcon({
      password: 'secret',
      chunkBytes: 4096,
      respond: (line) => (line === 'max' ? maximum : line === 'over' ? maximum + 'a' : 'ready'),
    });
    const connection = new RconConnection({
      host: '127.0.0.1',
      port: server.port,
      password: 'secret',
    });
    try {
      expect((await connection.command('max')) === maximum).toBe(true);
      const error = await connection.command('over').catch((e: unknown) => e);
      expect(rconFailureOf(error)).toBe('protocol_error');
      expect(await connection.command('retry')).toBe('ready');
    } finally {
      connection.close();
    }
  });

  it('accepts an empty response when the sentinel never arrives', async () => {
    const server = await fakeRcon({ password: 'secret', ignoreSentinel: true });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    expect(await rconCommand(endpoint, 'list', { key: 'srv_empty', commandTimeoutMs: 200 })).toBe(
      '',
    );
  });

  it('retires a direct socket if a timed-out command is still buffered', async () => {
    const server = await fakeRcon({ password: 'test', respond: (line) => line });
    const connection = new RconConnection({
      host: '127.0.0.1',
      port: server.port,
      password: 'test',
    });
    try {
      expect(await connection.command('first')).toBe('first');
      const socket = connection['socket']!;
      socket.cork();
      await expect(connection.command('stalled', { commandTimeoutMs: 120 })).rejects.toMatchObject({
        retryable: false,
      });
      expect(socket.destroyed).toBe(true);
      socket.uncork();
      expect(await connection.command('next')).toBe('next');
      expect(server.commands).toEqual(['first', 'next']);
    } finally {
      connection.close();
    }
  });

  it('discards late output and sentinel packets after timeout on a reused connection', async () => {
    const late: Buffer[] = [];
    let received = 0;
    const server = await fakeRcon({
      password: 'secret',
      intercept(socket, id) {
        // Hold both replies until the second command actually arrives.
        received += 1;
        if (received <= 2) {
          late.push(frame(id, RCON_TYPE.response, 'stale'));
          return true;
        }
        if (received === 3) socket.write(Buffer.concat(late));
        return false;
      },
      respond: () => 'fresh',
    });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const options = { key: 'srv_late', commandTimeoutMs: 400 };
    const first = await rconCommand(endpoint, 'one', options).catch((e: unknown) => e);
    expect(rconFailureOf(first)).toBe('timeout');
    expect(await rconCommand(endpoint, 'two', options)).toBe('fresh');
    expect(server.connections).toBe(1);
  });

  it('reuses one connection across commands and closes it on demand', async () => {
    const server = await fakeRcon({ password: 'secret', respond: () => 'ok' });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };

    await rconCommand(endpoint, 'one', { key: 'srv_pool' });
    await rconCommand(endpoint, 'two', { key: 'srv_pool' });

    expect(server.connections).toBe(1);
    expect(pooledRconCount()).toBe(1);

    closeAllRcon();
    expect(pooledRconCount()).toBe(0);
  });
});

describe('private relay transport', () => {
  function open(port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => resolve(socket));
      socket.once('error', reject);
    });
  }

  it('uses the verified stream, pools by container and retires the old identity before switching', async () => {
    const game = await fakeRcon({
      password: 'protected',
      respond: (line) => line + '-ready',
      chunkBytes: 2,
    });
    const panel = await fakeRcon({ password: 'protected' });
    const signals: AbortSignal[] = [];
    const launch = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return open(game.port);
    });
    const endpoint = (containerId: string) => ({
      host: '127.0.0.1',
      port: panel.port,
      password: 'protected',
      relay: { containerId, open: launch },
    });
    const key = 'srv_bridge';
    const commands = ['list', 'players', 'health'].map((line) =>
      rconCommand(endpoint('first'), line, { key }),
    );
    expect(await Promise.all(commands)).toEqual(['list-ready', 'players-ready', 'health-ready']);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);
    expect(await rconCommand(endpoint('second'), 'new', { key })).toBe('new-ready');
    expect(launch).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(game.commands).toEqual(['list', 'players', 'health', 'new']);
    expect(panel.connections).toBe(0);
    closeRcon(key);
    expect(signals[1]?.aborted).toBe(true);
  });

  it.each(['reject', 'throw'] as const)(
    'does not fall back to panel TCP or disclose %s details after private launch failure',
    async (mode) => {
      const panel = await fakeRcon({ password: 'secret' });
      const launch = vi.fn(() => {
        const error = new Error('private-daemon-detail');
        if (mode === 'throw') throw error;
        return Promise.reject(error);
      });
      const endpoint = {
        host: '127.0.0.1',
        port: panel.port,
        password: 'secret',
        relay: { containerId: 'game', open: launch },
      };
      const key = 'srv_deny';
      const send = () => rconCommand(endpoint, 'do once', { key }).catch((error: unknown) => error);
      const responses = await Promise.all([send(), send()]);
      expect(responses.map(rconFailureOf)).toEqual(['unreachable', 'unreachable']);
      expect(String(responses[0]) + JSON.stringify(responses)).not.toMatch(
        /private-daemon-detail|secret/,
      );
      expect(rconFailureOf(await send())).toBe('unreachable');
      expect(launch).toHaveBeenCalledTimes(1);
      expect(panel.connections).toBe(0);
    },
  );

  it('does not retain private relay write errors during authentication', async () => {
    const stream = new PassThrough();
    vi.spyOn(stream, 'write').mockImplementationOnce(() => {
      throw new Error('private-daemon-detail');
    });
    const connection = new RconConnection({
      host: 'private.invalid',
      port: 25575,
      password: 'synthetic',
      relay: { containerId: 'fixture', open: async () => stream },
    });
    try {
      const failure = await connection.command('list').catch((error: unknown) => error);
      expect(rconFailureOf(failure)).toBe('unreachable');
      expect((failure as Error).cause).toBeUndefined();
      expect(stream.destroyed).toBe(true);
    } finally {
      connection.close();
    }
  });

  it.each(['cancel', 'timeout'])(
    'closes a late stream without writing credentials after %s',
    async (mode) => {
      const stream = new PassThrough();
      const write = vi.spyOn(stream, 'write');
      let finish!: (socket: PassThrough) => void;
      const launch = vi.fn(
        (_signal: AbortSignal) =>
          new Promise<PassThrough>((resolve) => {
            finish = resolve;
          }),
      );
      const endpoint = {
        host: '127.0.0.1',
        port: 25575,
        password: 'secret',
        relay: { containerId: 'late', open: launch },
      };
      const key = 'srv_abandoned';
      const response = rconCommand(endpoint, 'do once', {
        key,
        connectTimeoutMs: 75,
        commandTimeoutMs: 2000,
      }).catch((error: unknown) => error);
      expect(launch).toHaveBeenCalledTimes(1);
      if (mode === 'cancel') closeRcon(key);
      expect(rconFailureOf(await response)).toBe(mode === 'cancel' ? 'offline' : 'timeout');
      expect(launch.mock.calls[0]?.[0].aborted).toBe(true);
      finish(stream);
      await new Promise((resolve) => setImmediate(resolve));
      expect(stream.destroyed).toBe(true);
      expect(write).not.toHaveBeenCalled();
    },
  );
});

describe('pool identity and admission', () => {
  it('compares the full private endpoint snapshot after the caller changes its settings', () => {
    const endpoint = { host: '127.0.0.1', port: 25575, password: 'synthetic-original' };
    const connection = new RconConnection(endpoint);
    expect(connection.matches({ ...endpoint })).toBe(true);
    expect(connection.matches({ ...endpoint, host: 'localhost' })).toBe(false);
    expect(connection.matches({ ...endpoint, port: 25576 })).toBe(false);
    endpoint.password = 'synthetic-modified';
    expect(connection.matches(endpoint)).toBe(false);
    expect(JSON.stringify(connection)).not.toContain('synthetic-');
    connection.close();
  });

  it('reauthenticates after equal-length changes and retires stale work without replay', async () => {
    let observed!: () => void;
    const active = new Promise<void>((resolve) => {
      observed = resolve;
    });
    let retired!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      retired = resolve;
    });
    const config: FakeRconOptions = {
      onDisconnect: retired,
      password: 'before',
      respond: (command) => {
        if (command === 'active') observed();
        return 'ok';
      },
    };
    const server = await fakeRcon(config);
    const endpoint = { host: '127.0.0.1', port: server.port, password: config.password };
    const run = (line: string) => rconCommand(endpoint, line, { key: 'srv_rotate' });
    const first = run('first');
    // The original settings must still be used by the in-progress handshake.
    endpoint.password = 'unused';
    expect(await first).toBe('ok');
    endpoint.password = 'before';
    config.ignoreSentinel = true;
    const old = ['active', 'queued'].map((line) => run(line).catch((e: unknown) => e));
    await active;
    config.password = 'second';
    config.ignoreSentinel = false;
    endpoint.password = config.password;
    const fresh = run('fresh');
    expect((await Promise.all(old)).map(rconFailureOf)).toEqual(['offline', 'offline']);
    expect(await fresh).toBe('ok');
    await disconnected;
    expect(await run('next')).toBe('ok');
    expect(server.connections).toBe(2);
    expect(server.commands).toEqual(['first', 'active', 'fresh', 'next']);
  });

  it('leaves accepted work alone when an oversized request supplies a new endpoint', async () => {
    const server = await fakeRcon({ password: 'secret', respond: (line) => line });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const opts = { key: 'srv_invalid' };
    const first = rconCommand(endpoint, 'first', opts);
    const next = rconCommand(endpoint, 'next', opts);
    const invalid = rconCommand({ ...endpoint, password: 'unused' }, 'é'.repeat(32768), opts);
    await expect(invalid).rejects.toMatchObject({ code: 'bad_request' });
    expect(await Promise.all([first, next])).toEqual(['first', 'next']);
    expect(server.connections).toBe(1);
  });

  it('attempts a failed handshake once per burst and immediately accepts corrected settings', async () => {
    const server = await fakeRcon({ password: 'secret', respond: (line) => line });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'wrong!' };
    const run = (line: string) => rconCommand(endpoint, line, { key: 'srv_failed_burst' });
    const failed = await Promise.all(
      Array.from({ length: 12 }, (_, i) => run(String(i)).catch((e: unknown) => e)),
    );
    expect(failed.every((e) => rconFailureOf(e) === 'auth_failed')).toBe(true);
    await expect(run('cooldown')).rejects.toBe(failed[0]);
    expect(server.connections).toBe(1);
    endpoint.password = 'secret';
    expect(await run('corrected')).toBe('corrected');
    expect(server.connections).toBe(2);
    expect(server.commands).toEqual(['corrected']);
  });

  it('keeps 32 callers in arrival order and refuses excess before sending', async () => {
    const server = await fakeRcon({ password: 'secret', respond: (line) => line });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const run = (line: string) => rconCommand(endpoint, line, { key: 'srv_queue' });
    const lines = Array.from({ length: 32 }, (_, i) => (i === 0 ? '' : 'list ' + i));
    const outputs = Promise.all(lines.map(run));
    await expect(run('overflow')).rejects.toMatchObject({ code: 'rate_limited', retryable: true });
    expect(await outputs).toEqual(lines);
    expect(await run('retry')).toBe('retry');
    expect(server.commands).toEqual([...lines, 'retry']);
    expect(server.connections).toBe(1);
  });

  it('bounds queued UTF-8 bytes, rejecting only the requests over either limit', async () => {
    const server = await fakeRcon({ password: 'secret', respond: () => 'ok' });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const run = (line: string) => rconCommand(endpoint, line, { key: 'srv_queue_bytes' });
    const full = 'é'.repeat((64 * 1024 - 10) / 2);
    const lines = [full, full, full, full, 'é'.repeat(20)];
    const accepted = Promise.all(lines.map(run));
    await expect(run('x')).rejects.toMatchObject({ code: 'rate_limited', retryable: true });
    await expect(run(full + 'x')).rejects.toMatchObject({ code: 'bad_request' });
    expect(await accepted).toEqual(lines.map(() => 'ok'));
    expect(await run('retry')).toBe('ok');
    expect(server.commands).toEqual([...lines, 'retry']);
    expect(server.connections).toBe(1);
  });

  it('never evicts in-flight commands when every pool slot is occupied', async () => {
    const server = await fakeRcon({ password: 'secret', respond: (line) => line });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const submit = (key: string) => rconCommand(endpoint, key, { key });
    const keys = Array.from({ length: 64 }, (_, i) => 'srv_' + i);
    const replies = Promise.all(keys.map(submit));
    await expect(submit('srv_overflow')).rejects.toMatchObject({
      code: 'rate_limited',
      retryable: true,
    });
    expect(await replies).toEqual(keys);
    expect(await submit('srv_retry')).toBe('srv_retry');
    expect(server.commands).toHaveLength(65);
    expect(pooledRconCount()).toBe(64);
  });
});

describe('request deadlines', () => {
  it('expires short waiters in place and skips a command with too little reply time left', async () => {
    let ready!: () => void;
    const captured = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let release!: () => void;
    const replies: Buffer[] = [];
    const server = await fakeRcon({
      password: 'secret',
      intercept(socket, id) {
        if (replies.length >= 2) return false;
        replies.push(frame(id, RCON_TYPE.response, replies.length ? '' : 'head'));
        if (replies.length === 2) {
          release = () => {
            socket.write(Buffer.concat(replies));
          };
          ready();
        }
        return true;
      },
      respond: (line) => line,
    });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const submit = (line: string, commandTimeoutMs: number) =>
      rconCommand(endpoint, line, { key: 'srv_deadlines', commandTimeoutMs }).catch(
        (error: unknown) => error,
      );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const head = submit('head', 5000);
      const short = submit('short', 200);
      const near = submit('near', 600);
      const fresh = submit('fresh', 2000);
      await captured;
      await vi.advanceTimersByTimeAsync(550);
      expect(await short).toMatchObject({ code: 'rate_limited', retryable: true });
      expect(server.commands).toEqual([]);
      release();
      expect(await head).toBe('head');
      expect(await near).toMatchObject({ code: 'rate_limited', retryable: true });
      expect(await fresh).toBe('fresh');
      expect(server.commands).toEqual(['fresh']);
      expect(server.connections).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      closeAllRcon();
      vi.useRealTimers();
    }
  });

  it('charges queue time to the reply deadline and avoids retry advice after sending', async () => {
    let first!: () => void;
    let second!: () => void;
    const sent = new Promise<void>((resolve) => {
      first = resolve;
    });
    const sentNext = new Promise<void>((resolve) => {
      second = resolve;
    });
    let received = 0;
    const server = await fakeRcon({
      password: 'secret',
      intercept() {
        received++;
        if (received === 2) first();
        if (received === 4) second();
        return received <= 4;
      },
      respond: (line) => line,
    });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const submit = (line: string, commandTimeoutMs: number) =>
      rconCommand(endpoint, line, { key: 'srv_reply', commandTimeoutMs }).catch(
        (error: unknown) => error,
      );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const one = submit('one', 1000);
      const two = submit('two', 1200);
      await sent;
      await vi.advanceTimersByTimeAsync(1000);
      expect(await one).toMatchObject({
        retryable: false,
        message: expect.stringMatching(/may have run/),
      });
      await sentNext;
      await vi.advanceTimersByTimeAsync(200);
      expect(await two).toMatchObject({ retryable: false, details: { rcon: ['timeout'] } });
      expect(await submit('fresh', 1000)).toBe('fresh');
      expect(server.commands).toEqual(['fresh']);
      expect(server.connections).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      closeAllRcon();
      vi.useRealTimers();
    }
  });

  it('expires an unready handshake without caching the first caller’s budget or error', async () => {
    let ready!: () => void;
    const held = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const settings: FakeRconOptions = {
      password: 'secret',
      holdAuth: ready,
      respond: (line) => line,
    };
    const server = await fakeRcon(settings);
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const key = 'srv_handshake_budget';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const early = rconCommand(endpoint, 'expired', {
        key,
        commandTimeoutMs: 200,
        connectTimeoutMs: 1000,
      }).catch((error: unknown) => error);
      await held;
      settings.holdAuth = undefined;
      await vi.advanceTimersByTimeAsync(200);
      expect(await early).toMatchObject({ code: 'rate_limited', retryable: true });
      expect(await rconCommand(endpoint, 'ready', { key })).toBe('ready');
      expect(server.connections).toBe(2);
      expect(server.commands).toEqual(['ready']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      closeAllRcon();
      vi.useRealTimers();
    }
  });

  it('distinguishes a lost reply from unsent work and reconnects without replay', async () => {
    let packets = 0;
    const server = await fakeRcon({
      password: 'secret',
      intercept(socket) {
        packets++;
        if (packets === 2) socket.destroy();
        return packets <= 2;
      },
      respond: (line) => line,
    });
    const endpoint = { host: '127.0.0.1', port: server.port, password: 'secret' };
    const submit = (line: string) =>
      rconCommand(endpoint, line, { key: 'srv_disconnect' }).catch((error: unknown) => error);
    const [active, queued] = await Promise.all([submit('lost'), submit('unsent')]);
    expect(active).toMatchObject({
      retryable: false,
      message: expect.stringMatching(/may have run/),
    });
    expect(queued).toMatchObject({
      retryable: true,
      message: expect.stringMatching(/before this queued command was sent/),
    });
    expect(await submit('next')).toBe('next');
    expect(server.connections).toBe(2);
    expect(server.commands).toEqual(['next']);
  });
});

describe('failures', () => {
  it('distinguishes a rejected password from an unreachable host', async () => {
    const server = await fakeRcon({ password: 'secret' });

    const authFailure = await rconCommand(
      { host: '127.0.0.1', port: server.port, password: 'wrong' },
      'list',
      { key: 'srv_auth' },
    ).catch((error: unknown) => error);

    expect(authFailure).toBeInstanceOf(PlatterError);
    expect(rconFailureOf(authFailure)).toBe('auth_failed');
    // A misconfiguration, not a hiccup: nothing should retry it on a timer.
    expect((authFailure as PlatterError).retryable).toBe(false);

    await server.close();
    servers.length = 0;

    const unreachable = await rconCommand(
      { host: '127.0.0.1', port: server.port, password: 'secret' },
      'list',
      { key: 'srv_down' },
    ).catch((error: unknown) => error);

    expect(rconFailureOf(unreachable)).toBe('unreachable');
    expect((unreachable as PlatterError).retryable).toBe(true);
  });

  it('never puts the password in the error a caller sees', async () => {
    const server = await fakeRcon({ password: 'secret' });
    const password = 'hunter2-should-never-appear';

    const error = await rconCommand({ host: '127.0.0.1', port: server.port, password }, 'list', {
      key: 'srv_redact',
      label: 'Survival',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlatterError);
    expect(JSON.stringify((error as PlatterError).toBody())).not.toContain(password);
    expect((error as PlatterError).message).toContain('Survival');
  });

  it('does not open or reuse a socket after close during TCP setup', async () => {
    const server = await fakeRcon({ password: 'secret', respond: () => 'unexpected' });
    const connection = new RconConnection({
      host: '127.0.0.1',
      port: server.port,
      password: 'secret',
    });
    const answer = connection.command('list').catch((e: unknown) => e);
    // execute() starts in the first promise turn. The TCP callback has not run.
    await Promise.resolve();
    connection.close();
    connection.close();
    expect(rconFailureOf(await answer)).toBe('offline');
    expect(server.commands).toEqual([]);
    expect(connection.connected).toBe(false);
  });

  it('cancels authentication, an active command and queued callers on close', async () => {
    for (const phase of ['auth', 'command']) {
      let release!: () => void;
      const reached = new Promise<void>((resolve) => {
        release = resolve;
      });
      const server = await fakeRcon({
        password: 'secret',
        holdAuth: phase === 'auth' ? release : undefined,
        respond: () => {
          release();
          return 'reply';
        },
        ignoreSentinel: true,
      });
      const connection = new RconConnection(
        { host: '127.0.0.1', port: server.port, password: 'secret' },
        { connectTimeoutMs: 1000, commandTimeoutMs: 1000 },
      );
      const replies = ['one', 'two'].map((line) =>
        connection.command(line).catch((e: unknown) => e),
      );
      await reached;
      connection.close();
      const results = await Promise.all(replies);
      expect(results.map(rconFailureOf)).toEqual(['offline', 'offline']);
      expect(results[1]).toMatchObject({
        message: expect.stringMatching(/before this queued command was sent/),
      });
      expect(connection.connected).toBe(false);
      expect(server.commands).toEqual(phase === 'auth' ? [] : ['one']);
    }
  });

  it('times out rather than hanging when nothing answers', async () => {
    // A listening socket that never replies is exactly what a wedged server looks like.
    const accepted = new Set<Socket>();
    const silent = createServer((socket) => {
      accepted.add(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const address = silent.address();
    if (address === null || typeof address === 'string') throw new Error('no port assigned');

    const connection = new RconConnection(
      { host: '127.0.0.1', port: address.port, password: 'secret' },
      { connectTimeoutMs: 150, commandTimeoutMs: 150 },
    );
    const error = await connection.command('list').catch((caught: unknown) => caught);

    expect(rconFailureOf(error)).toBe('timeout');
    connection.close();
    // A server socket nobody ever read from stays paused and never notices the peer went
    // away, so `close()` would wait for it forever.
    for (const socket of accepted) socket.destroy();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });
});
