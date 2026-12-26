import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import * as native from '../../lib/native.js';
import * as query from '../../minecraft/query.js';
import * as rcon from '../../minecraft/rcon.js';
import { prisma } from '../../db.js';
import { Deferred } from '../../lib/async.js';
import { getLogHub, resetLogHubs } from '../../orchestration/log-buffer.js';
import {
  forgetPlayerHistory,
  getPlayerRoster,
  stopPlayerTracking,
  syncPlayerTrackers,
} from '../players.js';

const id = 'srv_java_history';
const key = 'players.' + id;
const where = { id };
const hub = () => getLogHub(id);
const line = (content: string, ms: number) =>
  hub().append({ stream: 'stdout', content, timestamp: new Date(ms) });
const startedAt = new Date(1_000);
const stored = () => prisma.setting.findUnique({ where: { key } });

beforeAll(async () => {
  const user = await prisma.user.create({
    data: {
      id: 'usr_observed',
      email: 'observer@example.test',
      username: 'fixture',
      displayName: 'Observer',
      passwordHash: 'unused',
    },
  });
  const node = await prisma.node.create({
    data: {
      id: 'nod_observed',
      name: 'Observed',
      driver: 'mock',
      endpoint: 'mock://local',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25100,
      memoryTotalMb: 16384,
      diskTotalMb: 102400,
      cpuCores: 2,
    },
  });
  await prisma.server.create({
    data: {
      id,
      name: 'Observed',
      blueprintKey: 'minecraft-java',
      status: 'running',
      nodeId: node.id,
      ownerId: user.id,
      memoryMb: 4096,
      diskMb: 10240,
      cpuCores: 2,
      startedAt,
    },
  });
});
beforeEach(async () => {
  await prisma.setting.deleteMany({ where: { key } });
  await prisma.allocation.deleteMany({ where: { serverId: id } });
  await prisma.server.update({
    where,
    data: { status: 'running', startedAt, variables: '{}' },
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await stopPlayerTracking();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLogHubs();
});

const join = (player: string, ms: number) =>
  line('[Server thread/INFO]: ' + player + ' joined the game', ms);
const leave = (player: string, ms: number) =>
  line('[Server thread/INFO]: ' + player + ' left the game', ms);

async function live() {
  vi.stubEnv('PLATTER_CONTAINER_NETWORK', '');
  await prisma.server.update({
    where,
    data: { variables: JSON.stringify({ RCON_PASSWORD: 'synthetic' }) },
  });
  await prisma.allocation.create({
    data: {
      id: 'alc_history',
      nodeId: 'nod_observed',
      serverId: id,
      hostPort: 25004,
      portName: 'rcon',
    },
  });
  return vi.spyOn(rcon, 'rconCommand').mockRejectedValue(new Error('Unexpected RCON'));
}
const reply = (n: number, names: string) =>
  'There are ' + n + ' of a max of 800 players online: ' + names;

it('keeps a live Java session through a panel restart, skips old log fragments, and respects event time on leave', async () => {
  await syncPlayerTrackers();
  join('Past', 900);
  line(
    '[Server thread/INFO]: Ada[/203.0.113.3:1212] logged in with entity id 151 at (8.0, 64.5, 7.0)',
    2000,
  );
  join('Ada', 3000);
  await stopPlayerTracking();
  expect((await stored())?.value).not.toContain('203.0.113.3');
  await syncPlayerTrackers();
  expect(await getPlayerRoster(id)).toMatchObject({
    source: 'logs',
    onlineCount: 1,
    players: [{ name: 'Ada', sessions: 1, onlineSince: new Date(2000).toISOString() }],
  });
  leave('Ada', 5000);
  join('Ada', 4000);
  expect(await getPlayerRoster(id)).toMatchObject({
    onlineCount: 0,
    players: [{ name: 'Ada', sessions: 1, playtimeMs: 3000 }],
  });
});

it.each(['starting', 'running', 'offline'])(
  'keeps downtime out of stored session totals during %s',
  async (status) => {
    await prisma.setting.create({
      data: {
        key,
        value: JSON.stringify([{ name: 'Ada', sessions: 4, onlineSince: 100, playtimeMs: 700 }]),
      },
    });
    const before = await stored();
    await prisma.server.update({
      where,
      data: { status, startedAt: status === 'offline' ? null : startedAt },
    });
    await syncPlayerTrackers();
    expect(await getPlayerRoster(id)).toMatchObject({
      onlineCount: 0,
      players: [{ name: 'Ada', playtimeMs: 700, online: false, sessions: 4 }],
    });
    expect(await stored()).toEqual(before);
    if (status === 'starting') {
      join('Ada', 2000);
      expect(await getPlayerRoster(id)).toMatchObject({
        onlineCount: 1,
        players: [{ sessions: 5 }],
      });
      hub().emitStatus('offline');
      join('Mallory', 3000);
      expect(await getPlayerRoster(id)).toMatchObject({
        onlineCount: 0,
        players: [{ name: 'Ada' }],
      });
    }
  },
);

it('bounds Java history during join-only bursts and makes room on a leave', async () => {
  await syncPlayerTrackers();
  for (let n = 0; n < 600; n++) join('Player' + n, 2000 + n);
  expect((await getPlayerRoster(id)).onlineCount).toBe(500);
  leave('Player20', 2700);
  join('Last', 2800);
  const roster = await getPlayerRoster(id);
  expect(roster.players).toHaveLength(500);
  expect(roster.players.some((player) => player.name === 'Last')).toBe(true);
  expect(roster.players.some((player) => player.name === 'Player20')).toBe(false);
  await stopPlayerTracking();
  expect(JSON.parse((await stored())!.value)).toHaveLength(500);
});

it('keeps the exact server count while bounding remembered names, and replaces departed players first', async () => {
  const list = await live();
  await syncPlayerTrackers();
  list.mockResolvedValueOnce(reply(512, Array.from({ length: 512 }, (_, i) => 'P' + i).join(', ')));
  const large = await getPlayerRoster(id);
  expect(large.onlineCount).toBe(512);
  expect(large.players).toHaveLength(500);
  list.mockResolvedValueOnce(reply(1, 'Ada'));
  const next = await getPlayerRoster(id);
  expect(next.players.filter((p) => p.online).map((p) => p.name)).toEqual(['Ada']);
  expect(next.players).toHaveLength(500);
});

it('never ends a logged session on a duplicate or incomplete RCON reply', async () => {
  const list = await live();
  await syncPlayerTrackers();
  join('Grace', 2000);
  for (const response of [
    reply(2, 'Ada, ADA'),
    reply(1, 'Ada, Ada'),
    reply(1, 'Ada, malformed user'),
    reply(2, 'Ada'),
  ]) {
    list.mockResolvedValueOnce(response);
    const roster = await getPlayerRoster(id);
    expect(
      roster.players
        .filter((p) => p.online)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['Ada', 'Grace']);
  }
  list.mockResolvedValueOnce(reply(1, 'Ada'));
  const done = await getPlayerRoster(id);
  expect(done.players.filter((p) => p.online).map((p) => p.name)).toEqual(['Ada']);
});

it('ignores a delayed live list when a newer console departure arrives first', async () => {
  const list = await live();
  await syncPlayerTrackers();
  join('Grace', 2000);
  const reading = new Deferred<void>();
  const result = new Deferred<string>();
  list.mockImplementationOnce(() => {
    reading.resolve(undefined);
    return result.promise;
  });
  const request = getPlayerRoster(id);
  await reading.promise;
  leave('Grace', 3000);
  result.resolve(reply(1, 'Grace'));
  await request;
  await stopPlayerTracking();
  expect(JSON.parse((await stored())!.value)).toMatchObject([
    { name: 'Grace', sessions: 1, onlineSince: null, playtimeMs: 1000 },
  ]);
});

it('does not recreate player records after deletion while the first roster read is pending', async () => {
  const list = await live();
  const reading = new Deferred<void>();
  const result = new Deferred<string>();
  list.mockImplementationOnce(() => {
    reading.resolve(undefined);
    return result.promise;
  });
  const request = getPlayerRoster(id);
  await reading.promise;
  await prisma.server.update({ where, data: { status: 'deleting' } });
  await forgetPlayerHistory(id);
  result.resolve(reply(1, 'Grace'));
  await expect(request).rejects.toMatchObject({ code: 'not_found' });
  expect(await stored()).toBeNull();
});

it.each(['tracker', 'cold'])(
  'keeps a newer live sample when replies finish out of order (%s)',
  async (mode) => {
    const list = await live();
    if (mode === 'tracker') await syncPlayerTrackers();
    const reading = new Deferred<void>();
    const result = new Deferred<string>();
    list.mockImplementationOnce(() => {
      reading.resolve(undefined);
      return result.promise;
    });
    const first = getPlayerRoster(id);
    await reading.promise;
    list.mockResolvedValueOnce(reply(1, 'Newer'));
    await getPlayerRoster(id);
    result.resolve(reply(1, 'Earlier'));
    await first;
    await stopPlayerTracking();
    expect(JSON.parse((await stored())!.value)).toMatchObject([{ name: 'Newer', sessions: 1 }]);
  },
);

it('bounds legacy history and skips invalid identifiers and impossible timestamps', async () => {
  const rows = Array.from({ length: 505 }, (_, i) => ({
    name: 'User' + i,
    onlineSince: 2000 + i,
    lastSeen: 2000 + i,
    firstSeen: 1e25,
  }));
  await prisma.setting.create({
    data: { key, value: JSON.stringify([...rows, { name: '203.0.113.5', onlineSince: 3000 }]) },
  });
  const roster = await getPlayerRoster(id);
  expect(roster.players).toHaveLength(500);
  expect(roster.players[0]).toMatchObject({ name: 'User504', firstSeen: null });
  expect(roster.players.at(-1)?.name).toBe('User5');
});

it('retains sessions on duplicate or invalid query names even if the distinct count matches', async () => {
  vi.stubEnv('PLATTER_CONTAINER_NETWORK', '');
  await prisma.server.update({
    where,
    data: { variables: JSON.stringify({ ENABLE_RCON: 'false' }) },
  });
  await prisma.allocation.create({
    data: {
      id: 'alc_query',
      nodeId: 'nod_observed',
      serverId: id,
      hostPort: 25005,
      portName: 'query',
      protocol: 'udp',
    },
  });
  const full = vi.spyOn(query, 'tryQueryFull').mockRejectedValue(new Error('Unexpected query'));
  await syncPlayerTrackers();
  join('Grace', 2000);
  const sample = async (players: string[], onlinePlayers = 1) => {
    full.mockResolvedValueOnce({
      ok: true,
      stat: {
        motd: 'fixture',
        gameType: 'SMP',
        map: 'map',
        onlinePlayers,
        maxPlayers: 800,
        hostPort: 25565,
        hostIp: '127.0.0.1',
        raw: {},
        version: '1.21.1',
        plugins: '',
        gameId: 'MINECRAFT',
        players,
      },
    });
    return getPlayerRoster(id);
  };
  for (const names of [
    ['Ada', 'ADA'],
    ['Ada', '203.0.113.9'],
  ]) {
    const result = await sample(names);
    expect(result).toMatchObject({
      source: 'query',
      actionsUnavailable: 'not_enabled',
      namesComplete: false,
      onlineCount: 1,
    });
    expect(
      result.players
        .filter((p) => p.online)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['Ada', 'Grace']);
  }
  const valid = await sample(['Ada']);
  expect(valid.namesComplete).toBe(true);
  expect(valid.players.filter((p) => p.online).map((p) => p.name)).toEqual(['Ada']);
  const overflow = await sample(
    Array.from({ length: 512 }, (_, i) => 'P' + i),
    512,
  );
  expect(overflow).toMatchObject({ onlineCount: 512, namesComplete: false });
  expect(overflow.players).toHaveLength(500);
});

it('does not close a new Java login if an older offline read completes after restart', async () => {
  await syncPlayerTrackers();
  await prisma.server.update({ where, data: { status: 'offline', startedAt: null } });
  hub().emitStatus('offline');
  const reading = new Deferred<void>();
  const result = new Deferred<void>();
  const run = native.runNative;
  vi.spyOn(native, 'runNative').mockImplementationOnce(async (...args) => {
    reading.resolve(undefined);
    await result.promise;
    return run(...args);
  });
  const request = getPlayerRoster(id);
  await reading.promise;
  const at = new Date();
  await prisma.server.update({ where, data: { status: 'starting', startedAt: at } });
  hub().emitStatus('starting');
  join('Grace', Date.now());
  result.resolve(undefined);
  await request;
  expect(await getPlayerRoster(id)).toMatchObject({
    players: [{ name: 'Grace', online: true, sessions: 1 }],
  });
});
