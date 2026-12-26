import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi } from 'vitest';
import { SERVER_STATUSES } from '@platter/shared';
import { listBlueprints } from '../blueprints.js';
import { prisma } from '../../db.js';
import { serverDataDir } from '../../lib/paths.js';
import { getDriver } from '../../orchestration/registry.js';
import { RCON_TYPE, RconPacketReader, closeRcon, encodeRconPacket } from '../../minecraft/rcon.js';
import * as native from '../../lib/native.js';
import * as rcon from '../../minecraft/rcon.js';
import * as query from '../../minecraft/query.js';
import {
  getBans,
  getPlayerCount,
  getPlayerRoster,
  getServerHealth,
  getWhitelist,
  kickPlayer,
  rconStatus,
  sendRconCommand,
  setOperator,
  setWhitelistEnabled,
} from '../players.js';

const id = 'srv_roster';
const root = serverDataDir(id);
const put = (file: string, contents: string) => writeFile(path.join(root, file), contents);

beforeAll(async () => {
  await prisma.user.create({
    data: {
      id: 'usr_roster',
      email: 'test@example.test',
      username: 'tester',
      displayName: 'Teacher',
      passwordHash: 'unused',
    },
  });
  await prisma.node.create({
    data: {
      id: 'nod_roster',
      name: 'test',
      driver: 'mock',
      endpoint: 'mock://local',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25999,
      memoryTotalMb: 8192,
      diskTotalMb: 100000,
      cpuCores: 4,
    },
  });
  await prisma.server.create({
    data: {
      id,
      name: 'Roster',
      blueprintKey: 'minecraft-java',
      status: 'offline',
      nodeId: 'nod_roster',
      ownerId: 'usr_roster',
      memoryMb: 4096,
      diskMb: 10240,
      cpuCores: 2,
    },
  });
  await prisma.setting.create({
    data: { key: 'players.' + id, value: JSON.stringify([{ name: 'Alice', sessions: 2 }]) },
  });
});
beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await prisma.server.update({
    where: { id },
    data: { status: 'offline', variables: '{}', containerId: null, blueprintKey: 'minecraft-java' },
  });
  await prisma.allocation.deleteMany({ where: { serverId: id } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeRcon(id);
});
afterAll(async () => {
  await prisma.$disconnect();
});

it('keeps offline history before boot and merges case-insensitive role names when available', async () => {
  expect(await getPlayerRoster(id)).toMatchObject({
    unavailable: 'offline',
    players: [{ name: 'Alice', sessions: 2, op: false, banned: false, whitelisted: false }],
  });
  await put('server.properties', 'white-list=true\r\nmax-players=38\r\n');
  await put('ops.json', '[{"name":"ALICE","level":3}]');
  await put('banned-players.json', '[{"name":"alice","source":"Admin","reason":"spam"}]');
  await put('banned-ips.json', '[{"ip":"203.0.113.1","reason":"spam"}]');
  await put('whitelist.json', '[{"name":"Alice"}]');
  expect(await getPlayerRoster(id)).toMatchObject({
    whitelistEnabled: true,
    maxPlayers: 38,
    players: [{ op: true, operatorLevel: 3, banned: true, banReason: 'spam', whitelisted: true }],
  });
  expect(await getWhitelist(id)).toEqual({ live: false, enabled: true, names: ['Alice'] });
  expect(await getBans(id)).toEqual({
    live: false,
    players: [{ target: 'alice', reason: 'spam', source: 'Admin' }],
    ips: [{ target: '203.0.113.1', reason: 'spam', source: null }],
  });
});

it('does not report a damaged or linked list as empty and retries the next request', async () => {
  await put('whitelist.json', '[{"name":"Ali');
  await expect(getPlayerRoster(id)).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(getWhitelist(id)).rejects.toThrow('whitelist.json');
  expect(await getBans(id)).toMatchObject({ players: [], ips: [] });
  await put('whitelist.json', '[]');
  expect(await getWhitelist(id)).toMatchObject({ names: [] });
  await symlink('whitelist.json', path.join(root, 'banned-ips.json'));
  await expect(getBans(id)).rejects.toThrow('banned-ips.json');
  expect((await getPlayerRoster(id)).players).toHaveLength(1);
});

it('does not follow a properties link for RCON or cache an unavailable password after a rewrite', async () => {
  await prisma.server.update({ where: { id }, data: { status: 'running' } });
  await prisma.allocation.create({
    data: {
      id: 'alc_roster',
      nodeId: 'nod_roster',
      serverId: id,
      hostPort: 25004,
      portName: 'rcon',
    },
  });
  await put('other', 'rcon.password=fixture-only');
  await symlink('other', path.join(root, 'server.properties'));
  const denied = await rconStatus(id);
  expect(denied).toMatchObject({ available: false, reason: 'no_password' });
  expect(denied.message).not.toContain('fixture-only');
  await rm(path.join(root, 'server.properties'));
  await put('server.properties', 'rcon.password=fixture-only');
  expect(await rconStatus(id)).toEqual({ available: true, reason: null, message: null });
});

async function bridgedGame() {
  vi.stubEnv('PLATTER_CONTAINER_NETWORK', 'bridge');
  const containerId = 'c'.repeat(64);
  const variables = { TYPE: 'MODRINTH', RCON_PASSWORD: 'fixture-only', ENABLE_QUERY: 'true' };
  await prisma.server.update({
    where: { id },
    data: { containerId, status: 'running', variables: JSON.stringify(variables) },
  });
  for (const [portName, hostPort, protocol] of [
    ['rcon', 25004, 'tcp'],
    ['query', 25005, 'udp'],
  ] as const) {
    await prisma.allocation.create({
      data: {
        id: 'alc_' + portName,
        nodeId: 'nod_roster',
        serverId: id,
        hostPort,
        portName,
        protocol,
        hostIp: portName === 'rcon' ? '127.0.0.1' : '0.0.0.0',
      },
    });
  }
  return { containerId, variables };
}

function privateGame(password: string) {
  const frames = new RconPacketReader();
  const received: string[] = [];
  const privateStream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      for (const packet of frames.push(chunk)) {
        if (packet.type === RCON_TYPE.auth) {
          this.push(
            encodeRconPacket({
              id: packet.body === password ? packet.id : -1,
              type: RCON_TYPE.command,
              body: '',
            }),
          );
        } else {
          if (packet.type === RCON_TYPE.command) received.push(packet.body);
          this.push(encodeRconPacket({ id: packet.id, type: RCON_TYPE.response, body: 'done' }));
        }
      }
      callback();
    },
  });
  const open = vi.fn(async (_id: string, _target: string, _signal: AbortSignal) => privateStream);
  return { privateStream, received, open };
}

it('reaches the exact Modrinth game over one private stream without sharing credentials in launch arguments', async () => {
  const { containerId, variables } = await bridgedGame();
  const driver = await getDriver('nod_roster');
  const { privateStream, received, open } = privateGame(variables.RCON_PASSWORD);
  driver.openRcon = open;
  try {
    await expect(sendRconCommand(id, 'list')).resolves.toBe('done');
    await expect(sendRconCommand(id, 'list uuids')).resolves.toBe('done');
    expect(received).toEqual(['list', 'list uuids']);
    expect(open).toHaveBeenCalledExactlyOnceWith(id, containerId, expect.any(AbortSignal));
    expect(open.mock.calls[0]?.[2].aborted).toBe(false);
    closeRcon(id);
    expect(open.mock.calls[0]?.[2].aborted).toBe(true);
    expect(privateStream.destroyed).toBe(true);
  } finally {
    delete driver.openRcon;
  }
});

it('routes a new command to a replacement driver even when the game ID and port stay the same', async () => {
  const { variables } = await bridgedGame();
  const nodeId = 'nod_roster';
  const first = privateGame(variables.RCON_PASSWORD);
  const next = privateGame(variables.RCON_PASSWORD);
  const select = async (endpoint: string) => {
    await prisma.node.update({ where: { id: nodeId }, data: { endpoint } });
    return getDriver(nodeId);
  };
  const original = await getDriver(nodeId);
  original.openRcon = first.open;
  try {
    await sendRconCommand(id, 'list');
    const replacement = await select('mock://other');
    replacement.openRcon = next.open;
    await sendRconCommand(id, 'list uuids');
    await sendRconCommand(id, 'list');
    expect(first.privateStream.destroyed).toBe(true);
    expect(first.received).toEqual(['list']);
    expect(next.received).toEqual(['list uuids', 'list']);
    expect(first.open).toHaveBeenCalledTimes(1);
    expect(next.open).toHaveBeenCalledTimes(1);
  } finally {
    closeRcon(id);
    delete original.openRcon;
    await select('mock://local');
  }
});

const counts = {
  motd: 'Alpine',
  gameType: 'SMP',
  map: 'map',
  onlinePlayers: 3,
  maxPlayers: 10,
  hostPort: 25565,
  hostIp: '127.0.0.1',
};
const fullQuery = (players: string[], onlinePlayers = players.length): query.QueryFullStat => ({
  ...counts,
  version: '1.21.1',
  gameId: 'MINECRAFT',
  plugins: '',
  players,
  onlinePlayers,
  raw: {},
});

it('requests counts without names and reports a live read-only roster when RCON is disabled', async () => {
  const { variables } = await bridgedGame();
  vi.stubEnv('PLATTER_CONTAINER_NETWORK', '');
  const original = await prisma.setting.findUniqueOrThrow({ where: { key: 'players.' + id } });
  const set = (enabled: boolean) =>
    prisma.server.update({
      where: { id },
      data: {
        variables: JSON.stringify({
          ...variables,
          ENABLE_RCON: 'false',
          ENABLE_QUERY: String(enabled),
        }),
      },
    });
  await set(true);
  const basic = vi.spyOn(query, 'tryQueryBasic').mockResolvedValue({ ok: true, stat: counts });
  const full = vi.spyOn(query, 'tryQueryFull').mockResolvedValue({
    ok: true,
    stat: fullQuery(['Alice', 'ALICE', 'Never a username']),
  });
  try {
    expect(await getPlayerCount(id)).toEqual({ online: 3, max: 10 });
    expect(basic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ host: '127.0.0.1', port: 25005, denyLoopback: false }),
    );
    expect(full).not.toHaveBeenCalled();
    expect(await getPlayerRoster(id)).toMatchObject({
      source: 'query',
      onlineCount: 3,
      maxPlayers: 10,
      actionsUnavailable: 'not_enabled',
      namesComplete: false,
      unavailable: null,
      players: [{ name: 'Alice', online: true }],
    });
    full.mockResolvedValueOnce({ ok: true, stat: fullQuery(['River'], 3) });
    expect(await getPlayerRoster(id)).toMatchObject({
      source: 'query',
      namesComplete: false,
      onlineCount: 3,
      players: expect.arrayContaining([expect.objectContaining({ name: 'Alice', online: true })]),
    });
    full.mockResolvedValueOnce({ ok: true, stat: fullQuery(['River']) });
    expect(await getPlayerRoster(id)).toMatchObject({
      source: 'query',
      namesComplete: true,
      onlineCount: 1,
      actionsUnavailable: 'not_enabled',
      players: [
        { name: 'River', online: true },
        { name: 'Alice', online: false },
      ],
    });
    await set(false);
    expect(await getPlayerCount(id)).toBeNull();
    expect(basic).toHaveBeenCalledTimes(1);
    expect(full).toHaveBeenCalledTimes(3);
  } finally {
    await prisma.setting.update({ where: { key: original.key }, data: { value: original.value } });
  }
});

it('keeps successful RCON actions available when only its list response needed Query', async () => {
  await bridgedGame();
  vi.stubEnv('PLATTER_CONTAINER_NETWORK', '');
  vi.spyOn(rcon, 'rconCommand').mockResolvedValue('Unsupported translation');
  vi.spyOn(query, 'tryQueryFull').mockResolvedValue({ ok: true, stat: fullQuery([]) });
  expect(await getPlayerRoster(id)).toMatchObject({
    source: 'query',
    onlineCount: 0,
    actionsUnavailable: null,
    namesComplete: true,
    unavailable: null,
  });
});

it('does not target panel loopback for a failed bridge, a missing game or a Minecraft query', async () => {
  const { variables } = await bridgedGame();
  const udp = vi.spyOn(query, 'tryQueryFull');
  await expect(rconStatus(id)).resolves.toMatchObject({ available: false, reason: 'unreachable' });
  await expect(getPlayerRoster(id)).resolves.toMatchObject({ unavailable: 'unreachable' });
  expect(udp).not.toHaveBeenCalled();
  const driver = await getDriver('nod_roster');
  driver.openRcon = vi.fn(async () => {
    throw new Error('unexpected');
  });
  try {
    await prisma.server.update({ where: { id }, data: { containerId: null } });
    await expect(rconStatus(id)).resolves.toMatchObject({
      available: false,
      reason: 'unreachable',
    });
    await prisma.server.update({
      where: { id },
      data: {
        containerId: 'd'.repeat(64),
        variables: JSON.stringify({ ...variables, RCON_PORT: '25580' }),
      },
    });
    await expect(sendRconCommand(id, 'list')).rejects.toMatchObject({
      details: { rcon: ['unreachable'] },
    });
    await prisma.server.update({
      where: { id },
      data: { variables: JSON.stringify({ ...variables, TYPE: 'unrecognized' }) },
    });
    await expect(rconStatus(id)).resolves.toMatchObject({
      available: false,
      reason: 'not_supported',
    });
    await prisma.server.update({ where: { id }, data: { blueprintKey: 'palworld' } });
    await getPlayerRoster(id);
    expect(udp).not.toHaveBeenCalled();
    expect(driver.openRcon).toBeDefined();
  } finally {
    delete driver.openRcon;
  }
});

it('matches the properties editor on literal, duplicate, escaped and continued settings', async () => {
  const lines = [
    'white-list=false\nwhite-list : TR\\u0055E\nmax-players 42\nmax-players=38',
    'white\\u002dlist : tRuE\r\nmax-players : 3\\\r\n  8\r\n',
    'motd=ignore\\\n  white-list=false\nwhite-list=true\nmax-\\\nplayers:38',
  ];
  for (const raw of lines) {
    await put('server.properties', raw);
    await expect(getPlayerRoster(id)).resolves.toMatchObject({
      whitelistEnabled: true,
      maxPlayers: 38,
    });
    await expect(getWhitelist(id)).resolves.toMatchObject({ enabled: true, live: false });
  }
  await put('server.properties', 'max-players=14\nwhite-list=true\n' + '\n'.repeat(8191));
  await expect(getPlayerRoster(id)).resolves.toMatchObject({
    whitelistEnabled: null,
    maxPlayers: null,
  });
  await expect(getWhitelist(id)).resolves.toMatchObject({ enabled: null });
});

it('does not inherit Java roles or player settings from an unrelated game directory', async () => {
  await prisma.server.update({ where: { id }, data: { blueprintKey: 'factorio' } });
  await put('server.properties', 'white-list=true\nmax-players=38\n');
  await put('ops.json', '[{"name":"Alice","level":3}]');
  await put('whitelist.json', '[{"name":"Alice"}]');
  await put('banned-players.json', '[{"name":"Alice","reason":"wrong game"}]');
  const worker = vi.spyOn(native, 'runNative');
  const roster = await getPlayerRoster(id);
  expect(roster).toMatchObject({
    source: 'logs',
    unavailable: 'offline',
    maxPlayers: null,
    whitelistEnabled: null,
    players: [
      {
        name: 'Alice',
        op: false,
        operatorLevel: null,
        banned: false,
        banReason: null,
        whitelisted: false,
      },
    ],
  });
  expect(worker).not.toHaveBeenCalled();
  await put('ops.json', 'invalid');
  await expect(getPlayerRoster(id)).resolves.toEqual(roster);
  expect(worker).not.toHaveBeenCalled();
});

const nonJava = listBlueprints()
  .map(({ key }) => key)
  .filter((key) => key !== 'minecraft-java');
it.each([...nonJava, 'removed-game'])(
  'keeps Java access lists and commands unavailable for %s without storage or network calls',
  async (blueprintKey) => {
    await bridgedGame();
    const history = () => prisma.setting.findUniqueOrThrow({ where: { key: 'players.' + id } });
    const before = await history();
    const worker = vi.spyOn(native, 'runNative');
    const udp = vi.spyOn(query, 'tryQueryFull').mockRejectedValue(new Error('Unexpected query'));
    const remote = vi.spyOn(rcon, 'rconCommand').mockRejectedValue(new Error('Unexpected RCON'));
    const unsupported = {
      code: 'invalid_state',
      details: { rcon: ['not_supported'] },
      retryable: false,
    };
    for (const status of SERVER_STATUSES) {
      await prisma.server.update({
        where: { id },
        data: { blueprintKey, status, suspended: status === 'suspended' },
      });
      expect(await getPlayerRoster(id), status).toMatchObject({
        source: 'logs',
        unavailable: status === 'running' ? 'not_supported' : 'offline',
        maxPlayers: null,
        whitelistEnabled: null,
        players: [{ name: 'Alice', sessions: 2, op: false, banned: false, whitelisted: false }],
      });
      expect(await getPlayerCount(id)).toBeNull();
      expect(await rconStatus(id)).toMatchObject({ available: false, reason: 'not_supported' });
      expect(await getServerHealth(id)).toEqual({
        tps: null,
        mspt: null,
        unavailable: 'unsupported',
      });
      await expect(getWhitelist(id)).rejects.toMatchObject(unsupported);
      await expect(getBans(id)).rejects.toMatchObject(unsupported);
      await expect(kickPlayer(id, 'Alice')).rejects.toMatchObject(unsupported);
      await expect(setOperator(id, 'Alice', true)).rejects.toMatchObject(unsupported);
      await expect(setWhitelistEnabled(id, true)).rejects.toMatchObject(unsupported);
      await expect(sendRconCommand(id, 'list')).rejects.toMatchObject(unsupported);
    }
    expect(await history()).toEqual(before);
    expect(worker).not.toHaveBeenCalled();
    expect(udp).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
  },
);
