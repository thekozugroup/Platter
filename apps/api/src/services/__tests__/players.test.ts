import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeAll, afterAll, beforeEach, it, expect } from 'vitest';
import { prisma } from '../../db.js';
import { serverDataDir } from '../../lib/paths.js';
import { getBans, getPlayerRoster, getWhitelist, rconStatus } from '../players.js';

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
  await prisma.server.update({ where: { id }, data: { status: 'offline' } });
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
