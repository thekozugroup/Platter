import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../db.js';
import { Deferred } from '../../lib/async.js';
import { getLogHub, resetLogHubs } from '../../orchestration/log-buffer.js';
import {
  forgetPlayerHistory,
  getPlayerRoster,
  stopPlayerTracking,
  syncPlayerTrackers,
} from '../players.js';

const id = 'srv_observed';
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
      blueprintKey: 'factorio',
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
  await prisma.server.update({
    where,
    data: { blueprintKey: 'factorio', status: 'running', startedAt },
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await stopPlayerTracking();
  vi.restoreAllMocks();
  resetLogHubs();
});

it('does not merge same-prefix display names or replay duplicate joins and leaves across a panel restart', async () => {
  await syncPlayerTrackers();
  expect(hub().subscriberCount).toBe(1);
  line('[JOIN] Ada East joined the game', 2000);
  line('[JOIN] Ada West joined the game', 3000);
  line('[JOIN] Ada West joined the game', 3500);
  line('[LEAVE] Ada East left the game', 4000);
  line('[LEAVE] Ada East left the game', 4500);
  hub().system('[JOIN] System joined the game');
  hub().append({ stream: 'stdout', content: '[JOIN] Partial joined the game', wrapped: true });
  await stopPlayerTracking();
  expect(hub().subscriberCount).toBe(0);
  await syncPlayerTrackers();
  expect(await getPlayerRoster(id)).toMatchObject({
    onlineCount: 1,
    players: [
      { name: 'Ada West', sessions: 1, online: true, onlineSince: new Date(3000).toISOString() },
      {
        name: 'Ada East',
        sessions: 1,
        playtimeMs: 2000,
        online: false,
        lastSeen: new Date(4000).toISOString(),
      },
    ],
  });
  line('[LEAVE] Ada West left the game', 6000);
  line('[JOIN] Ada West joined the game', 5000);
  line('[JOIN] Ada West joined the game', 8000);
  line('[LEAVE] Ada West left the game', 9000);
  expect(await getPlayerRoster(id)).toMatchObject({
    onlineCount: 0,
    players: [
      { name: 'Ada West', sessions: 2, playtimeMs: 4000 },
      { name: 'Ada East', sessions: 1 },
    ],
  });
});

it('does not carry an open session over a game reboot or reopen from post-exit text', async () => {
  await syncPlayerTrackers();
  line('[JOIN] Ada joined the game', 2000);
  await stopPlayerTracking();
  const before = await stored();
  await prisma.server.update({ where, data: { startedAt: new Date(3000), status: 'starting' } });
  await syncPlayerTrackers();
  expect(await getPlayerRoster(id)).toMatchObject({
    onlineCount: 0,
    players: [{ name: 'Ada', playtimeMs: 0 }],
  });
  expect(await stored()).toEqual(before);
  line('[JOIN] Ada joined the game', 4000);
  expect(await getPlayerRoster(id)).toMatchObject({ onlineCount: 1, players: [{ sessions: 2 }] });
  hub().emitStatus('offline');
  line('[JOIN] Ghost joined the game', 5000);
  expect(await getPlayerRoster(id)).toMatchObject({ onlineCount: 0, players: [{ name: 'Ada' }] });
});

it('tracks Valheim sightings without guessing online time or matching socket IDs', async () => {
  await prisma.server.update({ where, data: { blueprintKey: 'valheim' } });
  await prisma.setting.create({
    data: {
      key,
      value: JSON.stringify([{ name: 'Legacy', onlineSince: 1600, sessions: 1, playtimeMs: 400 }]),
    },
  });
  const before = await stored();
  await syncPlayerTrackers();
  expect(await getPlayerRoster(id)).toMatchObject({
    onlineCount: 0,
    unavailable: 'not_supported',
    unavailableMessage: expect.stringContaining('sightings only'),
    players: [{ name: 'Legacy', playtimeMs: 400, onlineSince: null }],
  });
  expect(await stored()).toEqual(before);
  line('Got character ZDOID from 李 小龍 : 321:1', 2000);
  line('Got character ZDOID from 李 小龍 : 123:1', 6000);
  line('Closing socket 10000000000000000', 7000);
  await stopPlayerTracking();
  expect((await stored())?.value).not.toContain('10000000000000000');
  expect(await getPlayerRoster(id)).toMatchObject({
    onlineCount: 0,
    players: [
      {
        name: '李 小龍',
        firstSeen: new Date(2000).toISOString(),
        lastSeen: new Date(6000).toISOString(),
        sessions: 0,
        online: false,
        playtimeMs: 0,
      },
      { name: 'Legacy', sessions: 1, playtimeMs: 400 },
    ],
  });
});

it('bounds active entries during a burst and retains open sessions before new sightings', async () => {
  await syncPlayerTrackers();
  for (let n = 0; n < 501; n++) line(`[JOIN] Player ${n} joined the game`, 2000 + n);
  expect((await getPlayerRoster(id)).onlineCount).toBe(500);
  line('[LEAVE] Player 10 left the game', 3000);
  line('[JOIN] Player 501 joined the game', 3100);
  const roster = await getPlayerRoster(id);
  expect(roster.players).toHaveLength(500);
  expect(roster.players.some(({ name }) => name === 'Player 501')).toBe(true);
  expect(roster.players.some(({ name }) => name === 'Player 10')).toBe(false);
});

it.each(['shutdown', 'forget'])('invalidates a pending tracker read on %s', async (mode) => {
  const gate = new Deferred<null>();
  const loading = new Deferred<void>();
  vi.spyOn(prisma.setting, 'findUnique').mockImplementationOnce((() => {
    loading.resolve(undefined);
    return gate.promise;
  }) as typeof prisma.setting.findUnique);
  const syncing = syncPlayerTrackers();
  await loading.promise;
  if (mode === 'shutdown') await stopPlayerTracking();
  else await forgetPlayerHistory(id);
  gate.resolve(null);
  await syncing;
  expect(hub().subscriberCount).toBe(0);
  expect(await stored()).toBeNull();
});

// Gate SQLite at the last possible moment, after the debounced snapshot is taken.
function delayFirstWrite() {
  const release = new Deferred<void>();
  const original = prisma.setting.upsert.bind(prisma.setting);
  const write = vi.spyOn(prisma.setting, 'upsert').mockImplementationOnce(((
    input: Parameters<typeof original>[0],
  ) => {
    return release.promise.then(() => original(input));
  }) as typeof original);
  return { write, release };
}

it('drains an older in-flight snapshot before saving a newer departure', async () => {
  await syncPlayerTrackers();
  const { write, release } = delayFirstWrite();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  line('[JOIN] Bob joined the game', 2000);
  vi.advanceTimersByTime(2000);
  line('[LEAVE] Bob left the game', 4000);
  const pending = stopPlayerTracking();
  vi.useRealTimers();
  try {
    expect(write).toHaveBeenCalledTimes(1);
    expect(hub().subscriberCount).toBe(0);
  } finally {
    release.resolve(undefined);
    await pending;
  }
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse((await stored())!.value)).toMatchObject([
    { name: 'Bob', playtimeMs: 2000, onlineSince: null },
  ]);
});

it('bounds shutdown without allowing a delayed save to recreate deleted history', async () => {
  await syncPlayerTrackers();
  const { write, release } = delayFirstWrite();
  line('[JOIN] Bob joined the game', 2000);
  try {
    await stopPlayerTracking();
    expect(write).toHaveBeenCalledTimes(1);
    expect(hub().subscriberCount).toBe(0);
  } finally {
    const deleted = forgetPlayerHistory(id);
    release.resolve(undefined);
    await deleted;
  }
  expect(await stored()).toBeNull();
}, 8000);

it('drops identifiers from Rust observations and detaches when no signal can be tracked', async () => {
  await prisma.server.update({ where, data: { blueprintKey: 'rust' } });
  await syncPlayerTrackers();
  line('127.0.0.1:50/10000000000000000/Jack Black joined [windows/10000000000000000]', 2000);
  line('127.0.0.1:50/10000000000000000/Jack Black disconnecting: quit', 3500);
  await stopPlayerTracking();
  const record = (await stored())!.value;
  expect(record).not.toContain('1000000000000');
  expect(record).not.toContain('127.0.0.1');
  expect(JSON.parse(record)).toMatchObject([
    { name: 'Jack Black', playtimeMs: 1500, onlineSince: null },
  ]);
  await prisma.server.update({ where, data: { blueprintKey: 'palworld' } });
  await syncPlayerTrackers();
  expect(hub().subscriberCount).toBe(0);
});
