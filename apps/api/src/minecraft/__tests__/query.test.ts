import { createSocket, type RemoteInfo } from 'node:dgram';
import { afterAll, afterEach, expect, it } from 'vitest';
import {
  closeAllQueries,
  queryBasicStat,
  queryFullStat,
  tryQueryBasic,
  tryQueryFull,
} from '../query.js';

// Disposable, loopback-only Java query peer. Each response echoes the
// client's session. Keep a transcript of the two packets and source ports.
afterAll(closeAllQueries);
const sockets = new Set<ReturnType<typeof createSocket>>();
afterEach(() => {
  for (const socket of sockets) socket.close();
  sockets.clear();
});

async function udp() {
  const socket = createSocket('udp4');
  sockets.add(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  return socket;
}

const challenge = Buffer.from('-32671\0');
const basic = Buffer.concat([
  Buffer.from(['Meadow', 'SMP', 'season 2', '2', '300', ''].join('\0')),
  Buffer.from([0xdd, 0x63]),
  Buffer.from('127.0.0.1\0'),
]);
const full = Buffer.concat([
  Buffer.from('splitnum\0'),
  Buffer.from([0x80, 0]),
  Buffer.from(
    [
      'hostname',
      'Meadow',
      'gametype',
      'SMP',
      'game_id',
      'MINECRAFT',
      'version',
      '1.21.1',
      'plugins',
      '',
      'map',
      'season 2',
      'numplayers',
      '3',
      'maxplayers',
      '300',
      'hostport',
      '25565',
      'hostip',
      '127.0.0.1',
      '',
      '',
    ].join('\0'),
  ),
  Buffer.from('\x01player_\0\0Alex\0River\0\0'),
]);

type Respond = (packet: Buffer, peer: RemoteInfo, send: (packet: Buffer) => void) => void;
async function fixture(reply: Respond) {
  const socket = await udp();
  const transcript: Array<{ packet: Buffer; source: number }> = [];
  socket.on('message', (packet, peer) => {
    transcript.push({ packet, source: peer.port });
    reply(packet, peer, (bytes) => socket.send(bytes, peer.port, peer.address));
  });
  return {
    options: { host: '127.0.0.1', port: socket.address().port, timeoutMs: 1500 },
    transcript,
  };
}

function answer(packet: Buffer, data: Buffer) {
  return Buffer.concat([packet.subarray(2, 7), data]);
}

it('sends both phases from the same port with a single session and a signed challenge', async () => {
  const { options, transcript } = await fixture((packet, _peer, send) => {
    send(answer(packet, packet[2] === 9 ? challenge : basic));
  });
  expect(await queryBasicStat(options)).toEqual({
    motd: 'Meadow',
    gameType: 'SMP',
    map: 'season 2',
    onlinePlayers: 2,
    maxPlayers: 300,
    hostPort: 25565,
    hostIp: '127.0.0.1',
  });
  expect(transcript).toHaveLength(2);
  const first = transcript[0]!;
  const last = transcript[1]!;
  expect(first.source).toBe(last.source);
  expect(first.packet).toHaveLength(7);
  expect(Array.from(first.packet.subarray(0, 3))).toEqual([0xfe, 0xfd, 9]);
  expect(first.packet.subarray(3).every((b) => b <= 15)).toBe(true);
  expect(last.packet).toHaveLength(11);
  expect(last.packet.readInt32BE(3)).toBe(first.packet.readInt32BE(3));
  expect(last.packet.readInt32BE(7)).toBe(-32671);
});

it('requests a full record without inventing names when only some players are listed', async () => {
  const { options, transcript } = await fixture((packet, _peer, send) => {
    send(answer(packet, packet[2] === 9 ? challenge : full));
  });
  const stat = await queryFullStat(options);
  expect(stat).toMatchObject({
    onlinePlayers: 3,
    maxPlayers: 300,
    players: ['Alex', 'River'],
    plugins: '',
    version: '1.21.1',
    raw: { hostname: 'Meadow', game_id: 'MINECRAFT' },
  });
  expect(transcript).toHaveLength(2);
  expect(transcript[1]!.packet).toHaveLength(15);
  expect(transcript[1]!.packet.readUInt32BE(11)).toBe(0);
  expect(transcript[1]!.source).toBe(transcript[0]!.source);
});

it.each(['peer', 'session'] as const)('ignores a stale reply from a different %s', async (kind) => {
  const other = await udp();
  const { options, transcript } = await fixture((packet, peer, send) => {
    if (packet[2] !== 9) {
      send(answer(packet, basic));
      return;
    }
    const stale = answer(packet, Buffer.from('42\0'));
    if (kind === 'peer') other.send(stale, peer.port, peer.address);
    else {
      stale[1] = stale[1]! ^ 1;
      send(stale);
    }
    send(answer(packet, challenge));
  });
  expect((await queryBasicStat(options)).onlinePlayers).toBe(2);
  expect(transcript[1]!.packet.readInt32BE(7)).toBe(-32671);
});

it.each(['42oops\0', '4294967296\0', '77', '2147483648\0', '8\0extra'])(
  'stops after an invalid handshake (%#)',
  async (token) => {
    const { options, transcript } = await fixture((packet, _peer, send) => {
      send(answer(packet, packet[2] === 9 ? Buffer.from(token) : basic));
    });
    expect(await tryQueryBasic(options)).toEqual({ ok: false, reason: 'malformed' });
    expect(transcript).toHaveLength(1);
  },
);

it.each(['basic', 'full', 'count'] as const)(
  'never turns a malformed %s record into an empty roster',
  async (what) => {
    const bad =
      what === 'basic'
        ? Buffer.from('bad\0')
        : what === 'full'
          ? full.subarray(0, full.indexOf('player_'))
          : Buffer.from(basic.toString('latin1').replace('\0' + '2\0', '\0' + '2X\0'), 'latin1');
    const { options } = await fixture((packet, _peer, send) => {
      send(answer(packet, packet[2] === 9 ? challenge : bad));
    });
    const read = what === 'full' ? tryQueryFull : tryQueryBasic;
    expect(await read(options)).toEqual({ ok: false, reason: 'malformed' });
  },
);

it('stops on cancellation and bounds an unanswered query', async () => {
  const stop = new AbortController();
  const { options, transcript } = await fixture(() => stop.abort());
  expect(await tryQueryBasic({ ...options, signal: stop.signal })).toEqual({
    ok: false,
    reason: 'timeout',
  });
  expect(await tryQueryFull({ ...options, signal: stop.signal })).toEqual({
    ok: false,
    reason: 'timeout',
  });
  expect(transcript).toHaveLength(1);
  expect(await tryQueryFull({ ...options, timeoutMs: 150 })).toEqual({
    ok: false,
    reason: 'timeout',
  });
});
