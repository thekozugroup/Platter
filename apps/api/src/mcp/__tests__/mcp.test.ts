import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type * as ModsService from '../../services/mods.js';
import type { McpPrincipal } from '../auth.js';

/**
 * The MCP surface, driven by a real MCP client over the SDK's in-memory transport.
 *
 * The important tests here are not "does it return data" — they are the four properties the
 * feature rests on: an agent cannot install a mod, a destructive tool will not fire without
 * confirmation, an under-scoped key is refused, and a protocol error is a protocol error
 * rather than a cheerful result that says "error" in prose.
 */

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const srcRoot = path.join(apiRoot, 'src');

/**
 * Only the upstream half of the mod service is replaced: resolving a project against Modrinth
 * is a network call, and it is not what these tests are about. Everything the proposal path
 * actually does — deduplication, the snapshot, the material digest, the write — stays real.
 *
 * `applyResolution` is replaced with a spy that fails loudly. It is the one function that can
 * put a file on a server's disk, and a test that only checked the disk afterwards would pass
 * just as happily if the installer had been called and failed.
 */
const installerSpy = vi.hoisted(() => vi.fn());
const planSpy = vi.hoisted(() => vi.fn());

vi.mock('../../services/mods.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ModsService>();
  return {
    ...actual,
    planModInstall: planSpy,
    applyResolution: installerSpy,
  };
});

const { prisma } = await import('../../db.js');
const { generateApiKey } = await import('../../plugins/auth.js');
const { modDetailSchema, modVersionSchema } = await import('../../mods/registry.js');
const { resolutionSchema } = await import('../../mods/resolve.js');
const { serverDataDir } = await import('../../services/lifecycle.js');
const { resolveApiKeyPrincipal } = await import('../auth.js');
const { createMcpServer } = await import('../server.js');
const { PLATTER_TOOLS, TOOL_NAMES, readRecentLines } = await import('../tools.js');

const NODE_ID = 'nod_test';
const OWNER_ID = 'usr_owner';
const STRANGER_ID = 'usr_stranger';
const SERVER_ID = 'srv_test';

/** Silent, and not the stdio logger: a test run should not paint stderr. */
function silentLogger(): FastifyBaseLogger {
  const noop = (): void => {};
  const logger: FastifyBaseLogger = {
    level: 'silent',
    fatal: noop,
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    trace: noop,
    silent: noop,
    child: () => logger,
  };
  return logger;
}

interface SeededKey {
  token: string;
  id: string;
}

async function seedKey(name: string, userId: string, scopes: string[]): Promise<SeededKey> {
  const generated = generateApiKey();
  const row = await prisma.apiKey.create({
    data: {
      id: `key_${name}`,
      userId,
      name,
      prefix: generated.prefix,
      tokenHash: generated.tokenHash,
      scopes: JSON.stringify(scopes),
    },
  });
  return { token: generated.token, id: row.id };
}

let fullKey: SeededKey;
let viewOnlyKey: SeededKey;
let strangerKey: SeededKey;

async function seed(): Promise<void> {
  await prisma.user.createMany({
    data: [
      {
        id: OWNER_ID,
        email: 'owner@example.com',
        username: 'owner',
        displayName: 'Ada Lovelace',
        passwordHash: 'x',
        role: 'member',
      },
      {
        id: STRANGER_ID,
        email: 'stranger@example.com',
        username: 'stranger',
        displayName: 'Nobody',
        passwordHash: 'x',
        role: 'member',
      },
    ],
  });

  await prisma.node.create({
    data: {
      id: NODE_ID,
      name: 'local',
      driver: 'mock',
      endpoint: '/var/run/docker.sock',
      publicHost: '127.0.0.1',
      portRangeStart: 25000,
      portRangeEnd: 25999,
      memoryTotalMb: 16384,
      diskTotalMb: 512000,
      cpuCores: 8,
      status: 'online',
    },
  });

  await prisma.server.create({
    data: {
      id: SERVER_ID,
      name: 'Survival',
      modpackBoot: 'private-boot-checkpoint',
      blueprintKey: 'minecraft-java',
      nodeId: NODE_ID,
      ownerId: OWNER_ID,
      status: 'offline',
      memoryMb: 4096,
      diskMb: 10240,
      cpuCores: 0,
      variables: JSON.stringify({
        EULA: 'true',
        TYPE: 'PAPER',
        VERSION: '1.21.1',
        RCON_PASSWORD: 'super-secret-value',
      }),
    },
  });

  await prisma.allocation.create({
    data: {
      id: 'alc_game',
      nodeId: NODE_ID,
      hostPort: 25565,
      protocol: 'tcp',
      serverId: SERVER_ID,
      portName: 'game',
      primary: true,
    },
  });

  fullKey = await seedKey('full', OWNER_ID, []);
  viewOnlyKey = await seedKey('viewonly', OWNER_ID, ['server.view']);
  strangerKey = await seedKey('stranger', STRANGER_ID, []);
}

async function truncate(): Promise<void> {
  await prisma.setting.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.allocation.deleteMany();
  await prisma.server.deleteMany();
  await prisma.apiKey.deleteMany();
  await prisma.node.deleteMany();
  await prisma.user.deleteMany();
}

function resourceText(result: Awaited<ReturnType<Client['readResource']>>) {
  const first = result.contents[0];
  if (!first || !('text' in first)) throw new Error('Expected a text resource.');
  return first.text;
}

interface Session {
  client: Client;
  close(): Promise<void>;
}

async function connect(token: string): Promise<Session> {
  const principal: McpPrincipal = await resolveApiKeyPrincipal(token, { ip: '10.0.0.1' });
  const server = createMcpServer({ principal: () => principal, logger: silentLogger() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-agent', version: '9.9.9' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** `callTool` never throws for an execution failure, so tests read the flag rather than catch. */
interface ToolCall {
  isError: boolean;
  text: string;
  structured: Record<string, unknown>;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCall> {
  const result = await client.callTool({ name, arguments: args });
  const content = Array.isArray(result.content) ? result.content : [];
  const first = content[0] as { type?: string; text?: string } | undefined;
  return {
    isError: result.isError === true,
    text: first?.text ?? '',
    structured: (result.structuredContent ?? {}) as Record<string, unknown>,
  };
}

beforeEach(async () => {
  await truncate();
  await seed();
  installerSpy.mockReset();
  planSpy.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------

describe('handshake and manifest', () => {
  it('completes an initialize handshake and advertises tools and resources', async () => {
    const session = await connect(fullKey.token);
    try {
      expect(session.client.getServerVersion()?.name).toBe('platter');
      expect(session.client.getServerCapabilities()?.tools).toBeDefined();
      expect(session.client.getServerCapabilities()?.resources).toBeDefined();
      // The instructions are the only place the safety rules are stated once, up front.
      expect(session.client.getInstructions()).toContain('You cannot install a mod');
    } finally {
      await session.close();
    }
  });

  it('lists every tool with a well-formed schema on both sides', async () => {
    const session = await connect(fullKey.token);
    try {
      const { tools } = await session.client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());

      for (const tool of tools) {
        expect(tool.inputSchema.type, tool.name).toBe('object');
        expect(tool.outputSchema?.type, tool.name).toBe('object');
        // Tool descriptions are the agent's only documentation; a stub is a bug.
        expect((tool.description ?? '').length, tool.name).toBeGreaterThan(80);
        expect(tool.annotations?.title, tool.name).toBeTruthy();
        // Nothing may leak the meta-schema URL into a client's context.
        expect(tool.inputSchema['$schema'], tool.name).toBeUndefined();
      }
    } finally {
      await session.close();
    }
  });

  it('pins the set of tools that can change anything', async () => {
    // A new write tool has to be added here deliberately. That is the point: the write
    // surface of an agent-facing API should never grow by accident.
    const writers = PLATTER_TOOLS.filter((tool) => tool.annotations.readOnlyHint !== true)
      .map((tool) => tool.name)
      .sort();
    expect(writers).toEqual([
      'ban_player',
      'create_server',
      'delete_server',
      'kick_player',
      'power_server',
      'propose_mod',
      'send_console_command',
      'whitelist_player',
    ]);
  });
});

describe('protocol errors', () => {
  it('rejects an unknown tool with a JSON-RPC error, not a tool result', async () => {
    const session = await connect(fullKey.token);
    try {
      await expect(
        session.client.callTool({ name: 'install_mod', arguments: {} }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    } finally {
      await session.close();
    }
  });

  it('rejects malformed arguments with a JSON-RPC error naming the field', async () => {
    const session = await connect(fullKey.token);
    try {
      const failure = await session.client
        .callTool({ name: 'get_server', arguments: {} })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(McpError);
      expect((failure as McpError).code).toBe(ErrorCode.InvalidParams);
      expect((failure as McpError).message).toContain('serverId');
    } finally {
      await session.close();
    }
  });

  it('refuses an argument outside the response cap at the schema boundary', async () => {
    const session = await connect(fullKey.token);
    try {
      await expect(
        session.client.callTool({
          name: 'get_logs',
          arguments: { serverId: SERVER_ID, lines: 50_000 },
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    } finally {
      await session.close();
    }
  });

  it('reports an execution failure as a tool result so the agent can read it', async () => {
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'get_server', { serverId: 'srv_missing' });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('not_found');
    } finally {
      await session.close();
    }
  });
});

describe('authorisation', () => {
  it('cannot install a Modrinth pack through create_server even with a full key', async () => {
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'create_server', {
        name: 'Unreviewed',
        blueprintKey: 'minecraft-java',
        nodeId: NODE_ID,
        variables: {
          EULA: 'true',
          TYPE: 'MODRINTH',
          MODRINTH_MODPACK: 'Pack1234',
          MODRINTH_VERSION: 'Older123',
        },
        startOnCreate: false,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('forbidden');
      expect(await prisma.server.count()).toBe(1);
    } finally {
      await session.close();
    }
  });

  it('lets a full key read the servers it owns', async () => {
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'list_servers');
      expect(result.isError).toBe(false);
      expect(result.structured['total']).toBe(1);
    } finally {
      await session.close();
    }
  });

  it('uses the same count as the panel once per running status sample, including failures', async () => {
    const players = await import('../../services/players.js');
    const count = vi
      .spyOn(players, 'getPlayerCount')
      .mockResolvedValueOnce({ online: 8, max: 60 })
      .mockRejectedValueOnce(new Error('No reply'))
      .mockResolvedValue(null);
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'running' } });
    const session = await connect(viewOnlyKey.token);
    try {
      const first = await call(session.client, 'get_server_status', { serverId: SERVER_ID });
      expect(first.structured).toMatchObject({
        status: 'running',
        playersOnline: 8,
        playersMax: 60,
        usageAvailable: false,
        cpuPercent: null,
      });
      expect(count).toHaveBeenCalledTimes(1);
      const second = await call(session.client, 'get_server_status', { serverId: SERVER_ID });
      expect(second.structured).toMatchObject({
        status: 'running',
        playersOnline: null,
        playersMax: null,
      });
      expect(count).toHaveBeenCalledTimes(2);
    } finally {
      count.mockRestore();
      await session.close();
    }
  });

  it('preserves measured memory when CPU has no baseline over MCP', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const session = await connect(viewOnlyKey.token);
    const driver = await getDriver(NODE_ID);
    const usage = vi.spyOn(driver, 'usage').mockResolvedValue({
      cpuPercent: null,
      memoryBytes: 1234,
      memoryLimitBytes: 4096,
      blockReadBytes: 0,
      blockWriteBytes: 0,
      pids: 1,
      networkRxBytes: 99,
      networkTxBytes: 20,
      sampledAt: new Date(),
    });
    try {
      const result = await call(session.client, 'get_server_status', { serverId: SERVER_ID });
      expect(result.structured).toMatchObject({
        usageAvailable: true,
        cpuPercent: null,
        memoryBytes: 1234,
        networkRxBytes: 99,
      });
    } finally {
      usage.mockRestore();
      await session.close();
    }
  });

  it('marks a capped list of online names as incomplete, even when the live source was complete', async () => {
    const players = await import('../../services/players.js');
    let onlineCount = 201;
    const roster = vi.spyOn(players, 'getPlayerRoster').mockImplementation(async () => ({
      source: 'query',
      onlineCount,
      namesComplete: true,
      maxPlayers: 300,
      actionsUnavailable: 'not_enabled',
      unavailable: null,
      unavailableMessage: null,
      whitelistEnabled: null,
      players: Array.from({ length: 201 }, (_, index) => ({
        name: 'Player' + index,
        online: index < onlineCount,
        playtimeMs: 0,
        sessions: 1,
        firstSeen: null,
        lastSeen: null,
        onlineSince: null,
        op: false,
        operatorLevel: null,
        whitelisted: false,
        banned: false,
        banReason: null,
      })),
    }));
    const session = await connect(fullKey.token);
    try {
      for (onlineCount of [201, 200]) {
        const result = await call(session.client, 'list_players', { serverId: SERVER_ID });
        expect(result.structured).toMatchObject({
          total: 201,
          truncated: true,
          onlineCount,
          namesComplete: onlineCount === 200,
          actionsUnavailable: 'not_enabled',
        });
        expect(result.structured['players']).toHaveLength(200);
      }
    } finally {
      roster.mockRestore();
      await session.close();
    }
  });

  it('requires the player grant before returning player history from MCP', async () => {
    const scoped = await seedKey('playerroster', OWNER_ID, ['players.read']);
    for (const [key, allowed] of [
      [viewOnlyKey, false],
      [scoped, true],
      [fullKey, true],
    ] as const) {
      const session = await connect(key.token);
      try {
        const result = await call(session.client, 'list_players', { serverId: SERVER_ID });
        expect(result.isError).toBe(!allowed);
        if (allowed) expect(result.structured).toHaveProperty('players');
        else expect(result.text).toContain('players.read');
      } finally {
        await session.close();
      }
    }
  });

  it('rejects an under-privileged key on a tool outside its scopes', async () => {
    const session = await connect(viewOnlyKey.token);
    try {
      const readable = await call(session.client, 'list_servers');
      expect(readable.isError).toBe(false);

      const denied = await call(session.client, 'delete_server', {
        serverId: SERVER_ID,
        confirm: true,
        confirmServerName: 'Survival',
      });
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain('forbidden');
      expect(denied.text).toContain('server.delete');

      // And the scope check ran before anything touched the row.
      expect(await prisma.server.count()).toBe(1);
    } finally {
      await session.close();
    }
  });

  it('skips panel loopback addresses in Docker and never probes a private service through the public hostname', async () => {
    await prisma.allocation.create({
      data: {
        id: 'alc_private',
        nodeId: NODE_ID,
        hostPort: 25575,
        hostIp: '127.0.0.1',
        protocol: 'tcp',
        portName: 'rcon',
        serverId: SERVER_ID,
      },
    });
    const session = await connect(viewOnlyKey.token);
    vi.stubEnv('PLATTER_CONTAINER_NETWORK', 'bridge');
    try {
      const result = await call(session.client, 'check_reachability', {
        serverId: SERVER_ID,
        timeoutMs: 200,
      });
      expect(result.isError, result.text).toBe(false);
      expect(result.structured['checks']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'game', reachable: null, latencyMs: null }),
          expect.objectContaining({ name: 'rcon', reachable: null, latencyMs: null }),
        ]),
      );
      await prisma.node.update({ where: { id: NODE_ID }, data: { publicHost: 'remote.invalid' } });
      const remote = await call(session.client, 'check_reachability', {
        serverId: SERVER_ID,
        timeoutMs: 200,
      });
      expect(remote.structured['checks']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'rcon',
            reachable: null,
            detail: expect.stringContaining('game host'),
          }),
        ]),
      );
    } finally {
      vi.unstubAllEnvs();
      await session.close();
    }
  });

  it("answers 'not found' for a server the principal has no relationship to", async () => {
    const session = await connect(strangerKey.token);
    try {
      const result = await call(session.client, 'get_server', { serverId: SERVER_ID });
      // Never `forbidden`: that would confirm the server exists.
      expect(result.isError).toBe(true);
      expect(result.text).toContain('not_found');
    } finally {
      await session.close();
    }
  });

  it('filters player access lists on the tool and config resource using the effective scopes', async () => {
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: {
        variables: JSON.stringify({
          OPS: 'PrivatePlayer',
          WHITELIST: 'PrivatePlayer',
          ENABLE_WHITELIST: 'true',
        }),
      },
    });
    for (const key of [viewOnlyKey, fullKey]) {
      const session = await connect(key.token);
      try {
        const result = await call(session.client, 'get_server', { serverId: SERVER_ID });
        expect(result.isError).toBe(false);
        const config = await session.client.readResource({
          uri: `platter://servers/${SERVER_ID}/config`,
        });
        for (const text of [result.text, JSON.stringify(result.structured), resourceText(config)]) {
          expect(text).toContain('ENABLE_WHITELIST');
          if (key === viewOnlyKey) {
            expect(text).toContain('[redacted]');
            expect(text).not.toContain('PrivatePlayer');
          } else {
            expect(text).toContain('PrivatePlayer');
          }
        }
      } finally {
        await session.close();
      }
    }
  });

  it('redacts password variables from server configuration', async () => {
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'get_server', { serverId: SERVER_ID });
      const server = result.structured['server'] as { variables: Record<string, string> };
      expect(server.variables['RCON_PASSWORD']).toBe('[redacted]');
      expect(JSON.stringify(result.structured)).not.toMatch(/modpackBoot|private-boot-checkpoint/);
      expect(result.structured['redactedVariables']).toEqual(['RCON_PASSWORD']);
      expect(JSON.stringify(result.structured)).not.toContain('super-secret-value');
    } finally {
      await session.close();
    }
  });
});

it('summarises every reading when a long history contains uneven buckets', async () => {
  const series = await import('../../services/timeseries.js');
  const session = await connect(fullKey.token);
  try {
    const at = Math.floor(Date.now() / 60_000) * 60_000 - 180_000;
    series.recordSample(SERVER_ID, 'cpu', 4, new Date(at));
    series.recordSample(SERVER_ID, 'cpu', 8, new Date(at + 10_000));
    series.recordSample(SERVER_ID, 'cpu', 18, new Date(at + 60_000));
    await series.flushSamples();
    const { isError, structured } = await call(session.client, 'get_metrics', {
      serverId: SERVER_ID,
      metric: 'cpu',
      range: '6h',
    });
    expect(isError).toBe(false);
    expect(structured).toMatchObject({
      resolution: '1m',
      total: 2,
      summary: { min: 4, max: 18, avg: 10, latest: 18 },
    });
  } finally {
    series.resetTimeseriesState();
    await session.close();
  }
});

describe('destructive tools', () => {
  it('refuses to delete without both confirmations and changes nothing', async () => {
    const session = await connect(fullKey.token);
    try {
      const unconfirmed = await call(session.client, 'delete_server', { serverId: SERVER_ID });
      expect(unconfirmed.isError).toBe(false);
      expect(unconfirmed.structured['deleted']).toBe(false);
      expect(String(unconfirmed.structured['message'])).toContain('confirm: true');

      const wrongName = await call(session.client, 'delete_server', {
        serverId: SERVER_ID,
        confirm: true,
        confirmServerName: 'Not The Server',
      });
      expect(wrongName.structured['deleted']).toBe(false);

      expect(await prisma.server.count()).toBe(1);
      expect(await prisma.auditLog.count({ where: { action: 'server.deleted' } })).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('refuses commands for a read-only console even if the game speaks RCON', async () => {
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { status: 'running', blueprintKey: 'project-zomboid' },
    });
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'send_console_command', {
        serverId: SERVER_ID,
        command: 'players',
      });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/read-only/i);
      const reader = await connect(viewOnlyKey.token);
      try {
        const denied = await call(reader.client, 'send_console_command', {
          serverId: SERVER_ID,
          command: 'players',
        });
        expect(denied.isError).toBe(true);
        expect(denied.text).toContain('forbidden');
        expect(denied.text).not.toContain('read-only');
      } finally {
        await reader.close();
      }
      expect(await prisma.auditLog.count({ where: { action: 'server.command' } })).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('refuses a stop without confirmation', async () => {
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'running' } });
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'power_server', {
        serverId: SERVER_ID,
        action: 'stop',
      });
      expect(result.isError).toBe(false);
      expect(result.structured['applied']).toBe(false);
      expect(result.structured['statusAfter']).toBe('running');
      expect(await prisma.auditLog.count({ where: { action: 'server.power' } })).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('refuses a ban without confirmation before it reaches the game', async () => {
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'ban_player', {
        serverId: SERVER_ID,
        player: 'Steve',
      });
      expect(result.structured['banned']).toBe(false);
      expect(result.structured['output']).toBeNull();
    } finally {
      await session.close();
    }
  });

  it('refuses a power transition the lifecycle forbids, and says what is legal', async () => {
    await prisma.server.update({ where: { id: SERVER_ID }, data: { status: 'installing' } });
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'power_server', {
        serverId: SERVER_ID,
        action: 'start',
        confirm: true,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('invalid_state');
      expect(result.text).toContain('kill');
    } finally {
      await session.close();
    }
  });
});

it('forwards update cursors and reports incomplete registry coverage without installing', async () => {
  const service = await import('../../services/mods.js');
  const revision = 'a'.repeat(64);
  const cursor = '60.' + revision;
  const coverage = { total: 61, checked: 0, unavailable: 1, revision, nextCursor: null };
  const lookup = vi.spyOn(service, 'checkModUpdates').mockResolvedValue({ data: [], coverage });
  const session = await connect(fullKey.token);
  try {
    const result = await call(session.client, 'check_mod_updates', { serverId: SERVER_ID, cursor });
    expect(result.structured).toMatchObject({ updates: [], total: 0, coverage });
    expect(lookup.mock.calls[0]?.[3]).toBe(cursor);
    expect(installerSpy).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    await session.close();
  }
});

describe('propose_mod', () => {
  function fakePlan(): unknown {
    const detail = modDetailSchema.parse({
      source: 'modrinth',
      projectId: 'AANobbMI',
      slug: 'sodium',
      title: 'Sodium',
      summary: 'A modern rendering engine.',
      description: 'Long description.',
      license: 'LGPL-3.0-only',
      serverSide: 'optional',
      url: 'https://modrinth.com/mod/sodium',
    });
    const version = modVersionSchema.parse({
      source: 'modrinth',
      projectId: 'AANobbMI',
      versionId: 'ver_1',
      name: 'Sodium 0.5.8',
      versionNumber: '0.5.8',
      gameVersions: ['1.21.1'],
      loaders: ['paper'],
      file: {
        filename: 'sodium-0.5.8.jar',
        url: 'https://cdn.modrinth.com/sodium-0.5.8.jar',
        sizeBytes: 512,
        sha512: 'a'.repeat(128),
      },
    });
    const resolution = resolutionSchema.parse({
      install: [
        {
          source: 'modrinth',
          projectId: 'AANobbMI',
          slug: 'sodium',
          title: 'Sodium',
          target: 'plugins',
          version,
          reason: 'requested',
        },
      ],
      satisfied: [],
      problems: [],
      installable: true,
    });
    return {
      context: {
        serverId: SERVER_ID,
        serverName: 'Survival',
        blueprintKey: 'minecraft-java',
        serverType: 'PAPER',
        gameVersion: '1.21.1',
        loaders: ['paper', 'bukkit', 'spigot'],
        target: 'plugins',
        installed: [],
      },
      detail,
      version,
      resolution,
    };
  }

  it('records a proposal, installs nothing, and never reaches the installer', async () => {
    planSpy.mockResolvedValue(fakePlan());
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'propose_mod', {
        serverId: SERVER_ID,
        source: 'modrinth',
        project: 'sodium',
        rationale: 'Paper server with a full render distance; this is the standard fix.',
      });

      expect(result.isError).toBe(false);
      expect(result.structured['installed']).toBe(false);
      expect(result.structured['status']).toBe('pending');
      const proposalId = String(result.structured['proposalId']);
      expect(proposalId).toMatch(/^mpr_/);

      // It really is durable, and it really is pending.
      const stored = await prisma.setting.findMany({
        where: { key: { startsWith: `mods.proposal.${SERVER_ID}.` } },
      });
      expect(stored).toHaveLength(1);
      expect(JSON.parse(stored[0]!.value).status).toBe('pending');

      // The one function that could put a file on disk was never called…
      expect(installerSpy).not.toHaveBeenCalled();
      // …and nothing appeared where a mod would land.
      await expect(stat(path.join(serverDataDir(SERVER_ID), 'plugins'))).rejects.toThrow();
    } finally {
      await session.close();
    }
  });

  it('carries the agent identity onto the proposal so a reviewer sees who asked', async () => {
    planSpy.mockResolvedValue(fakePlan());
    const session = await connect(fullKey.token);
    try {
      await call(session.client, 'propose_mod', {
        serverId: SERVER_ID,
        source: 'modrinth',
        project: 'sodium',
        rationale: 'Rendering performance.',
      });

      const stored = await prisma.setting.findFirst({
        where: { key: { startsWith: `mods.proposal.${SERVER_ID}.` } },
      });
      const proposal = JSON.parse(stored!.value) as {
        proposedById: string;
        proposedByName: string;
      };
      expect(proposal.proposedById).toBe(OWNER_ID);
      expect(proposal.proposedByName).toContain('test-agent');
      expect(proposal.proposedByName).toContain('Ada Lovelace');
    } finally {
      await session.close();
    }
  });

  it('requires ai.use, which a view-only key does not hold', async () => {
    planSpy.mockResolvedValue(fakePlan());
    const session = await connect(viewOnlyKey.token);
    try {
      const result = await call(session.client, 'propose_mod', {
        serverId: SERVER_ID,
        source: 'modrinth',
        project: 'sodium',
        rationale: 'Rendering performance.',
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('ai.use');
      expect(await prisma.setting.count()).toBe(0);
    } finally {
      await session.close();
    }
  });
});

describe('the installer is not reachable from this module', () => {
  const MCP_SOURCES = [
    'mcp/auth.ts',
    'mcp/tools.ts',
    'mcp/resources.ts',
    'mcp/server.ts',
    'mcp/stdio.ts',
    'routes/mcp.ts',
  ];

  /** Every named binding this file imports, paired with the module it came from. */
  function importsOf(source: string): Array<{ specifier: string; bindings: string[] }> {
    const found: Array<{ specifier: string; bindings: string[] }> = [];
    const named = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g;
    for (const match of source.matchAll(named)) {
      const bindings = (match[1] ?? '')
        .split(',')
        .map(
          (entry) =>
            entry
              .replace(/^\s*type\s+/, '')
              .split(/\s+as\s+/)[0]
              ?.trim() ?? '',
        )
        .filter((entry) => entry.length > 0);
      found.push({ specifier: match[2] ?? '', bindings });
    }
    const bare = /import\s+(?:type\s+)?(?:\w+|\*\s+as\s+\w+)\s+from\s+'([^']+)'/g;
    for (const match of source.matchAll(bare)) {
      found.push({ specifier: match[1] ?? '', bindings: [] });
    }
    return found;
  }

  /** The symbols that can write a mod file to a server's volume, or authorise one. */
  const BANNED_BINDINGS = new Set([
    'applyResolution',
    'approve',
    'forgetInstalledMod',
    'installModFile',
    'recordInstalledMod',
    'removeInstalledMod',
    'removeModFile',
  ]);

  it('imports neither the installer module nor any symbol that writes a mod', async () => {
    for (const relative of MCP_SOURCES) {
      const source = await readFile(path.join(srcRoot, relative), 'utf8');

      for (const entry of importsOf(source)) {
        expect(entry.specifier, `${relative} imports ${entry.specifier}`).not.toMatch(
          /mods\/install/,
        );
        for (const binding of entry.bindings) {
          expect(BANNED_BINDINGS.has(binding), `${relative} imports ${binding}`).toBe(false);
        }
      }

      // A dynamic import would sidestep the scan above entirely.
      expect(source, relative).not.toMatch(/import\s*\(\s*['"][^'"]*mods\/install/);
      expect(source, relative).not.toMatch(/\brequire\s*\(\s*['"][^'"]*mods\/install/);
    }
  });

  it('exposes no tool that installs, updates or removes a file', () => {
    for (const name of TOOL_NAMES) {
      expect(name).not.toMatch(/^(install|uninstall|update_mod|remove)/);
    }
    expect(TOOL_NAMES).toContain('propose_mod');
  });
});

describe('resources', () => {
  it('lists the fixed resources plus one pair per visible server', async () => {
    const session = await connect(fullKey.token);
    try {
      const { resources } = await session.client.listResources();
      const uris = resources.map((resource) => resource.uri);
      expect(uris).toContain('platter://servers');
      expect(uris).toContain('platter://blueprints');
      expect(uris).toContain(`platter://servers/${SERVER_ID}/config`);
      expect(uris).toContain(`platter://servers/${SERVER_ID}/logs`);

      const { resourceTemplates } = await session.client.listResourceTemplates();
      expect(resourceTemplates.map((template) => template.uriTemplate)).toEqual([
        'platter://servers/{serverId}/config',
        'platter://servers/{serverId}/logs',
      ]);
    } finally {
      await session.close();
    }
  });

  it('reads the blueprint catalogue and a redacted server configuration', async () => {
    const session = await connect(fullKey.token);
    try {
      const catalogue = await session.client.readResource({ uri: 'platter://blueprints' });
      const body = JSON.parse(resourceText(catalogue)) as {
        blueprints: { key: string }[];
        minecraftServerTypes: { type: string }[];
      };
      expect(body.blueprints.some((blueprint) => blueprint.key === 'minecraft-java')).toBe(true);
      expect(body.minecraftServerTypes.some((entry) => entry.type === 'PAPER')).toBe(true);

      const config = await session.client.readResource({
        uri: `platter://servers/${SERVER_ID}/config`,
      });
      const text = resourceText(config);
      expect(text).not.toContain('super-secret-value');
      expect(text).not.toMatch(/modpackBoot|private-boot-checkpoint/);
      expect(text).toContain('[redacted]');
    } finally {
      await session.close();
    }
  });

  it('fails an unknown resource URI rather than returning empty contents', async () => {
    const session = await connect(fullKey.token);
    try {
      await expect(session.client.readResource({ uri: 'platter://nope' })).rejects.toBeInstanceOf(
        McpError,
      );
    } finally {
      await session.close();
    }
  });

  /**
   * The round-three finding, and the reason this is written as a loop over every static URI
   * rather than as one case.
   *
   * `listResources` checked `server.view` and the `list_servers` tool called `assertScope`,
   * but `readServerList` — the path that returns the same inventory in full — checked
   * nothing. The scope enforced on two surfaces out of three is the exact shape of the bug
   * round one closed on the audit route, and an `audit.read`-only key is precisely what an
   * operator hands to a third-party log shipper.
   */
  it('enforces server.view on every read path, not just the list and the tool', async () => {
    const auditOnly = await seedKey('auditonly', OWNER_ID, ['audit.read']);
    const powerOnly = await seedKey('poweronly', OWNER_ID, ['power.stop']);

    for (const key of [auditOnly, powerOnly]) {
      const session = await connect(key.token);
      try {
        // The tool has always refused; the resource must refuse identically.
        const viaTool = await call(session.client, 'list_servers', {});
        expect(viaTool.isError).toBe(true);

        await expect(session.client.readResource({ uri: 'platter://servers' })).rejects.toThrow(
          /server\.view/,
        );

        await expect(
          session.client.readResource({ uri: `platter://servers/${SERVER_ID}/config` }),
        ).rejects.toThrow(/server\.view/);

        // And nothing about the install leaks through the listing either.
        const { resources } = await session.client.listResources();
        const uris = resources.map((resource) => resource.uri);
        expect(uris).not.toContain(`platter://servers/${SERVER_ID}/config`);
      } finally {
        await session.close();
      }
    }
  });

  it('still serves the catalogue to a key with any scope — it names no server', async () => {
    const auditOnly = await seedKey('auditonly2', OWNER_ID, ['audit.read']);
    const session = await connect(auditOnly.token);
    try {
      const catalogue = await session.client.readResource({ uri: 'platter://blueprints' });
      expect(resourceText(catalogue)).toContain('minecraft-java');
    } finally {
      await session.close();
    }
  });
});

describe('bounded reads', () => {
  it('reports exactly how many older Unicode log lines were dropped from the 64 KiB tail', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const session = await connect(fullKey.token);
    const logs = vi
      .spyOn(await getDriver(NODE_ID), 'streamLogs')
      .mockImplementation(async function* () {
        for (let i = 0; i < 24; i++)
          yield { timestamp: new Date(), stream: 'stdout', content: `${i} ${'界'.repeat(1995)}` };
      });
    try {
      const tail = await call(session.client, 'get_logs', { serverId: SERVER_ID });
      expect(tail.isError).toBe(false);
      expect(Buffer.byteLength(tail.text)).toBeLessThanOrEqual(64 * 1024);
      expect(JSON.parse(tail.text)).toEqual(tail.structured);
      const kept = tail.structured['lines'] as { content: string }[];
      expect(kept).toHaveLength(10);
      expect(kept[0]?.content.startsWith('14 ')).toBe(true);
      expect(kept[9]?.content.startsWith('23 ')).toBe(true);
      expect(tail.structured).toMatchObject({
        capped: true,
        returned: 10,
        note: expect.stringContaining('Dropped 14 older lines'),
      });
    } finally {
      logs.mockRestore();
      await session.close();
    }
  });

  it('charges each neighboring line when short hits have long Unicode context', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const session = await connect(fullKey.token);
    const logs = vi
      .spyOn(await getDriver(NODE_ID), 'streamLogs')
      .mockImplementation(async function* () {
        for (let i = 0; i < 21; i++)
          yield {
            timestamp: new Date(),
            stream: 'stdout',
            content: i % 7 === 3 ? 'WARN' : '界'.repeat(2000),
          };
      });
    try {
      const hits = await call(session.client, 'search_logs', {
        serverId: SERVER_ID,
        pattern: 'WARN',
        contextLines: 3,
      });
      expect(Buffer.byteLength(JSON.stringify(hits.structured))).toBeLessThanOrEqual(64 * 1024);
      expect(hits.structured).toMatchObject({
        scanned: 21,
        matched: 3,
        truncated: true,
        searchGaveUp: false,
        matches: [{ index: 17 }],
      });
      const kept = hits.structured['matches'] as { context: unknown[] }[];
      expect(kept[0]?.context).toHaveLength(7);
    } finally {
      logs.mockRestore();
      await session.close();
    }
  });

  it('reports a found hit even if its entire context cannot fit after JSON escaping', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const session = await connect(fullKey.token);
    const logs = vi
      .spyOn(await getDriver(NODE_ID), 'streamLogs')
      .mockImplementation(async function* () {
        for (let i = 0; i < 7; i++)
          yield {
            timestamp: new Date(),
            stream: 'stdout',
            content: i === 3 ? 'WARN' : '\u001b'.repeat(2000),
          };
      });
    try {
      const args = { serverId: SERVER_ID, pattern: 'WARN' };
      const hits = await call(session.client, 'search_logs', { ...args, contextLines: 3 });
      expect(hits.structured).toMatchObject({
        scanned: 7,
        matched: 1,
        truncated: true,
        searchGaveUp: false,
        matches: [],
      });
      const retry = await call(session.client, 'search_logs', args);
      expect(retry.structured).toMatchObject({
        matched: 1,
        truncated: false,
        matches: [{ index: 3, content: 'WARN' }],
      });
    } finally {
      logs.mockRestore();
      await session.close();
    }
  });

  it('does not open a follow stream after cancellation during driver lookup', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const driver = await getDriver(NODE_ID);
    const server = await prisma.server.findUniqueOrThrow({ where: { id: SERVER_ID } });
    const logs = vi.spyOn(driver, 'streamLogs');
    try {
      const controller = new AbortController();
      const result = readRecentLines(server, 5, controller.signal);
      controller.abort();
      expect(await result).toMatchObject({
        lines: [],
        unavailable: expect.stringContaining('cancelled'),
      });
      expect(logs).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
    }
  });

  it('filters stream text and returns JS search matches with their original context', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const driver = await getDriver(NODE_ID);
    const session = await connect(fullKey.token);
    const logs = vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
      const timestamp = new Date();
      yield { content: 'Ready', stream: 'stdout', timestamp };
      yield { content: 'warn 12', stream: 'stderr', timestamp };
      yield { content: 'WARN 20', stream: 'stdout', timestamp };
    });
    try {
      const base = { serverId: SERVER_ID };
      const tail = await call(session.client, 'get_logs', {
        ...base,
        stream: 'stdout',
        filter: '^warn',
      });
      expect(tail.structured).toMatchObject({
        filterGaveUp: false,
        returned: 1,
        lines: [{ content: 'WARN 20' }],
      });
      const hits = await call(session.client, 'search_logs', {
        ...base,
        pattern: '(?<=warn )\\d+',
        maxMatches: 1,
        contextLines: 1,
      });
      expect(hits.structured).toMatchObject({
        scanned: 3,
        matched: 2,
        truncated: true,
        searchGaveUp: false,
        matches: [
          {
            index: 1,
            content: 'warn 12',
            context: [{ content: 'Ready' }, { content: 'warn 12' }, { content: 'WARN 20' }],
          },
        ],
      });
      const invalid = await call(session.client, 'search_logs', { ...base, pattern: '[' });
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain('not a valid regular expression');
    } finally {
      logs.mockRestore();
      await session.close();
    }
  });

  it('returns no lines and an explanation when the container does not exist', async () => {
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'get_logs', { serverId: SERVER_ID, lines: 10 });
      expect(result.isError).toBe(false);
      expect(result.structured['lines']).toEqual([]);
      expect(String(result.structured['unavailable'])).toContain('no container');
      expect(String(result.structured['note'])).toContain('incomplete');
    } finally {
      await session.close();
    }
  });

  it('checks complete lines once and presents evidence without inferring world damage or a Docker memory kill', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    await prisma.server.update({ where: { id: SERVER_ID }, data: { lastExitCode: 137 } });
    const session = await connect(fullKey.token);
    const logs = vi
      .spyOn(await getDriver(NODE_ID), 'streamLogs')
      .mockImplementation(async function* () {
        const timestamp = new Date();
        yield { content: 'Failed to load plugin Test.jar', stream: 'stderr', timestamp };
        yield {
          content: '<Player> java.lang.OutOfMemoryError: Java heap space',
          stream: 'stdout',
          timestamp,
        };
        yield {
          content: 'java.lang.OutOfMemoryError: Java heap space',
          wrapped: true,
          stream: 'stdout',
          timestamp,
        };
        yield {
          content: 'java.lang.UnsupportedClassVersionError: Test (class file version 69.0)',
          stream: 'stderr',
          timestamp,
        };
      });
    try {
      const result = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID });
      expect(result.isError).toBe(false);
      expect(logs).toHaveBeenCalledWith(SERVER_ID, expect.objectContaining({ follow: false }));
      const observations = result.structured['observations'] as { code: string }[];
      expect(observations).toContainEqual({
        code: 'unsupported_java_version',
        detail: expect.stringContaining('Java 25'),
        evidence: 'java.lang.UnsupportedClassVersionError: Test (class file version 69.0)',
      });
      const codes = observations.map(({ code }) => code);
      expect(codes).toContain('sigkill_exit');
      expect(codes).toContain('log_sample_incomplete');
      for (const code of [
        'corrupt_world',
        'world_read_failed',
        'oom_killed',
        'jvm_out_of_memory',
      ]) {
        expect(codes).not.toContain(code);
      }
    } finally {
      logs.mockRestore();
      await session.close();
    }
  });

  it.each(['get_logs', 'search_logs', 'diagnose_crash'])(
    'withholds %s after the client key is revoked mid-read',
    async (name) => {
      const { getDriver } = await import('../../orchestration/registry.js');
      const session = await connect(fullKey.token);
      const logs = vi
        .spyOn(await getDriver(NODE_ID), 'streamLogs')
        .mockImplementation(async function* () {
          await prisma.apiKey.delete({ where: { id: fullKey.id } });
          yield { content: 'secret console line', stream: 'stdout', timestamp: new Date() };
        });
      try {
        const result = await call(session.client, name, {
          serverId: SERVER_ID,
          ...(name === 'search_logs' && { pattern: 'line' }),
        });
        expect(logs).toHaveBeenCalledOnce();
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain('secret console line');
      } finally {
        logs.mockRestore();
        await session.close();
      }
    },
  );

  it('assembles crash evidence without a container to inspect', async () => {
    await prisma.server.update({
      where: { id: SERVER_ID },
      data: { status: 'crashed', lastExitCode: 137, lastCrashAt: new Date() },
    });
    const session = await connect(fullKey.token);
    try {
      const result = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID });
      expect(result.isError).toBe(false);
      const observations = result.structured['observations'] as { code: string }[];
      expect(observations.map((observation) => observation.code)).toContain('sigkill_exit');
      expect(observations.map((observation) => observation.code)).toContain('never_installed');
    } finally {
      await session.close();
    }
  });
});

describe('http transport', () => {
  /**
   * A real socket rather than `app.inject`: the transport hijacks the reply and writes an SSE
   * stream straight to it, which is exactly the part that a synthetic request would not
   * exercise. This is the only test here that binds a port; it binds 0 on loopback.
   */
  it('serves a full session over Streamable HTTP and tears it down on DELETE', async () => {
    const [
      { default: Fastify },
      { default: errorHandler },
      { default: mcpRoutes },
      { Client: HttpClient },
      { StreamableHTTPClientTransport },
    ] = await Promise.all([
      import('fastify'),
      import('../../plugins/error-handler.js'),
      import('../../routes/mcp.js'),
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    ]);

    const app = Fastify({ logger: false });
    await app.register(errorHandler);
    await app.register(mcpRoutes, { prefix: '/mcp' });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
      requestInit: { headers: { 'x-api-key': fullKey.token } },
    });
    const client = new HttpClient({ name: 'http-agent', version: '1.0.0' });

    try {
      await client.connect(transport);
      // The session id only exists if the server minted one and returned it in the header.
      expect(transport.sessionId).toMatch(/^[0-9a-f-]{36}$/);

      const { tools } = await client.listTools();
      expect(tools.length).toBe(TOOL_NAMES.length);

      const result = await client.callTool({ name: 'list_servers', arguments: {} });
      expect((result.structuredContent as { total: number }).total).toBe(1);

      await transport.terminateSession();
      expect(transport.sessionId).toBeUndefined();
    } finally {
      await client.close().catch(() => {});
      await app.close();
    }
  }, 30_000);

  it('refuses every method without an API key, and an unknown session with one', async () => {
    const [{ default: Fastify }, { default: errorHandler }, { default: mcpRoutes }] =
      await Promise.all([
        import('fastify'),
        import('../../plugins/error-handler.js'),
        import('../../routes/mcp.js'),
      ]);

    const app = Fastify({ logger: false });
    await app.register(errorHandler);
    await app.register(mcpRoutes, { prefix: '/mcp' });
    await app.ready();

    try {
      const anonymous = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      });
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.json().error.code).toBe('unauthenticated');

      // A browser session token is not a credential for the agent surface.
      const jwtish = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' },
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      });
      expect(jwtish.statusCode).toBe(401);

      const badKey = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'x-api-key': 'plt_deadbeef.not-the-secret' },
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      });
      expect(badKey.statusCode).toBe(401);

      const noSession = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'x-api-key': fullKey.token },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });
      expect(noSession.statusCode).toBe(400);
      expect(noSession.json().error.message).toContain('Mcp-Session-Id');

      const unknownSession = await app.inject({
        method: 'GET',
        url: '/mcp',
        headers: { 'x-api-key': fullKey.token, 'mcp-session-id': 'not-a-real-session' },
      });
      expect(unknownSession.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

// Last on purpose: closing the stdio server disconnects the shared Prisma client, and the
// suite has nothing left to run against it by then.
describe('stdio transport', () => {
  it('refuses to start without an API key, before touching anything', async () => {
    const { runStdioMcpServer, API_KEY_ENV } = await import('../stdio.js');
    delete process.env[API_KEY_ENV];
    await expect(runStdioMcpServer()).rejects.toThrow(/API key/i);
  });

  it('answers an initialize request on the streams it was given', async () => {
    const { PassThrough } = await import('node:stream');
    const { runStdioMcpServer } = await import('../stdio.js');

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = await runStdioMcpServer({
      apiKey: fullKey.token,
      logger: silentLogger(),
      stdin,
      stdout,
    });

    try {
      const firstLine = new Promise<string>((resolve) => {
        let buffer = '';
        stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const newline = buffer.indexOf('\n');
          if (newline >= 0) resolve(buffer.slice(0, newline));
        });
      });

      stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'stdio-agent', version: '1.0.0' },
          },
        })}\n`,
      );

      const response = JSON.parse(await firstLine) as {
        result: { serverInfo: { name: string }; instructions: string };
      };
      expect(response.result.serverInfo.name).toBe('platter');
      expect(response.result.instructions).toContain('You cannot install a mod');
    } finally {
      await handle.close();
    }
  }, 20_000);
});

describe('java version diagnosis', () => {
  /*
   * A plugin built for a newer Java is the quietest failure a Minecraft server has: the
   * server starts, reports healthy, answers pings, and the mod simply is not there. Found on
   * a real server, where WorldEdit 7.4.5 needed Java 25 on an image running Java 21.
   */
  it('translates a class-file version into the Java release a human can act on', async () => {
    const { analyzeLogs } = await import('../../services/log-analysis.js');
    const evidence =
      'org.bukkit.plugin.InvalidPluginException: java.lang.UnsupportedClassVersionError: ' +
      'com/sk89q/worldedit/bukkit/WorldEditPlugin has been compiled by a more recent version ' +
      'of the Java Runtime (class file version 69.0), this version of the Java Runtime only ' +
      'recognizes class file versions up to 65.0';

    const { findings } = await analyzeLogs(
      'minecraft-java',
      [{ content: evidence, stream: 'stderr', timestamp: new Date() }],
      new AbortController().signal,
    );
    const explained = findings[0]?.detail;
    // 69 - 44 = Java 25. Reporting "major version 69" would be useless to an operator.
    expect(explained).toContain('Java 25');
  });

  it('says nothing rather than guessing when the line carries no version', async () => {
    const { analyzeLogs } = await import('../../services/log-analysis.js');
    const { findings } = await analyzeLogs(
      'minecraft-java',
      [
        {
          content: 'java.lang.UnsupportedClassVersionError: something opaque',
          stream: 'stderr',
          timestamp: new Date(),
        },
      ],
      new AbortController().signal,
    );
    expect(findings[0]?.code).toBe('unsupported_java_version');
    expect(findings[0]?.detail).not.toMatch(/Java \d+/);
  });
});

it('keeps a bounded chronological suffix for logs, search and crash diagnosis', async () => {
  const { getDriver } = await import('../../orchestration/registry.js');
  const driver = await getDriver(NODE_ID);
  const session = await connect(fullKey.token);
  const timestamp = new Date();
  const latest = 'java.lang.OutOfMemoryError: Java heap space';
  const spy = vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
    for (let i = 0; i < 11; i++)
      yield { stream: 'stdout', content: 'part-' + i, timestamp, wrapped: true };
    yield { stream: 'stderr', content: latest, timestamp };
  });
  try {
    const tail = await call(session.client, 'get_logs', { serverId: SERVER_ID, lines: 10 });
    expect(tail.structured).toMatchObject({ capped: true, returned: 10 });
    const rows = tail.structured['lines'] as Array<{ content: string }>;
    expect(rows[0]?.content).toBe('part-2');
    expect(rows.at(-1)?.content).toBe(latest);
    const search = await call(session.client, 'search_logs', {
      serverId: SERVER_ID,
      window: 10,
      pattern: 'OutOfMemoryError',
    });
    expect(search.structured).toMatchObject({
      truncated: true,
      matched: 1,
      matches: [{ index: 9, content: latest }],
    });
    const report = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID, lines: 10 });
    expect(report.structured['observations']).toContainEqual(
      expect.objectContaining({ code: 'jvm_out_of_memory' }),
    );
    expect(report.structured['observations']).toContainEqual(
      expect.objectContaining({ code: 'log_sample_incomplete' }),
    );
  } finally {
    spy.mockRestore();
    await session.close();
  }
});

it('warns when a fragmented response never reaches the latest log output', async () => {
  const { getDriver } = await import('../../orchestration/registry.js');
  const driver = await getDriver(NODE_ID);
  const session = await connect(fullKey.token);
  const timestamp = new Date();
  let closed = false;
  let reads = 0;
  const spy = vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
    try {
      while (reads++ < 5000) yield { stream: 'stdout', content: 'x', timestamp, wrapped: true };
    } finally {
      closed = true;
    }
  });
  try {
    const tail = await call(session.client, 'get_logs', { serverId: SERVER_ID, lines: 10 });
    expect(tail.structured).toMatchObject({
      returned: 10,
      capped: true,
      unavailable: expect.stringContaining('Newer lines'),
    });
    expect(reads).toBe(4096);
    expect(closed).toBe(true);
    reads = 0;
    closed = false;
    const resource = await session.client.readResource({
      uri: `platter://servers/${SERVER_ID}/logs`,
    });
    expect(resourceText(resource)).toContain('Newer lines may be missing');
    expect(reads).toBe(4096);
    expect(closed).toBe(true);
  } finally {
    spy.mockRestore();
    await session.close();
  }
});

describe('diagnostic resources', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  async function fixture() {
    const { getDriver } = await import('../../orchestration/registry.js');
    const driver = await getDriver(NODE_ID);
    vi.spyOn(driver, 'inspect').mockResolvedValue({
      exists: true,
      id: 'mock',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      running: true,
      exitCode: null,
      state: 'running',
      restarting: false,
      oomKilled: false,
    });
    const usage = vi.spyOn(driver, 'usage').mockResolvedValue({
      cpuPercent: 12,
      memoryBytes: 1234,
      memoryLimitBytes: 2048,
      blockReadBytes: 0,
      blockWriteBytes: 0,
      pids: 1,
      networkRxBytes: 0,
      networkTxBytes: 0,
      sampledAt: new Date(),
    });
    const disk = vi.spyOn(driver, 'diskUsage').mockResolvedValue(5678);
    return { usage, disk };
  }

  it.each(['console only', 'lost view'])(
    'withholds resources from %s while preserving console access',
    async (mode) => {
      const key = await seedKey(
        'diagnostics',
        OWNER_ID,
        mode === 'console only' ? ['console.read'] : [],
      );
      const session = await connect(key.token);
      const { usage, disk } = await fixture();
      disk.mockImplementation(async () => {
        await prisma.apiKey.update({
          where: { id: key.id },
          data: { scopes: JSON.stringify(['console.read']) },
        });
        return 11 * 1024 ** 3;
      });
      try {
        const result = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID });
        expect(result.isError).toBe(false);
        expect(result.structured['resources']).toEqual({
          memoryLimitMb: null,
          memoryBytes: null,
          diskLimitMb: null,
          diskBytes: null,
        });
        const calls = mode === 'console only' ? 0 : 1;
        expect(disk).toHaveBeenCalledTimes(calls);
        expect(usage).toHaveBeenCalledTimes(calls);
        expect(result.structured['observations']).toContainEqual(
          expect.objectContaining({ code: 'resources_withheld' }),
        );
        expect(result.text).not.toContain('disk_pressure');
      } finally {
        await session.close();
      }
    },
  );

  it('retains the independent disk reading without reporting unavailable memory as zero', async () => {
    const session = await connect(fullKey.token);
    const { usage } = await fixture();
    usage.mockResolvedValueOnce(null);
    try {
      const result = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID });
      expect(result.isError).toBe(false);
      expect(result.structured['resources']).toMatchObject({
        memoryLimitMb: 4096,
        memoryBytes: null,
        diskBytes: 5678,
      });
      expect(result.structured['observations']).toContainEqual(
        expect.objectContaining({ code: 'resources_unavailable' }),
      );
    } finally {
      await session.close();
    }
  });

  it('distinguishes verified zero disk bytes from an unavailable passive scan', async () => {
    const session = await connect(fullKey.token);
    const { disk } = await fixture();
    disk.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('internal disk detail'));
    try {
      for (const diskBytes of [0, null]) {
        const result = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID });
        expect(result.isError).toBe(false);
        expect(disk).toHaveBeenCalledWith(SERVER_ID, expect.any(AbortSignal), { passive: true });
        expect(result.structured['resources']).toEqual({
          memoryLimitMb: 4096,
          memoryBytes: 1234,
          diskLimitMb: 10240,
          diskBytes,
        });
        expect(result.text.includes('resources_unavailable')).toBe(diskBytes === null);
        expect(result.text).not.toContain('internal disk detail');
      }
    } finally {
      await session.close();
    }
  });

  it('keeps a completed memory reading when the passive disk scan exceeds the deadline', async () => {
    const session = await connect(fullKey.token);
    const { disk } = await fixture();
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 3000 ? deadline.signal : timeout(ms),
    );
    let finish!: (n: number) => void;
    const pending = new Promise<number>((resolve) => {
      finish = resolve;
    });
    disk.mockImplementationOnce(() => {
      setImmediate(() => deadline.abort());
      return pending;
    });
    try {
      const result = await call(session.client, 'diagnose_crash', { serverId: SERVER_ID });
      expect(result.isError).toBe(false);
      expect(result.structured['resources']).toMatchObject({ memoryBytes: 1234, diskBytes: null });
      expect(result.structured['observations']).toContainEqual(
        expect.objectContaining({ code: 'resources_unavailable' }),
      );
      expect(disk.mock.calls[0]?.[1]?.aborted).toBe(true);
    } finally {
      finish(0);
      await session.close();
    }
  });

  it('propagates cancellation to resource reads and never opens history after cancellation', async () => {
    const { getDriver } = await import('../../orchestration/registry.js');
    const { getTool } = await import('../tools.js');
    const principal = await resolveApiKeyPrincipal(fullKey.token, { ip: '10.0.0.1' });
    const controller = new AbortController();
    const { usage, disk } = await fixture();
    const stream = vi.spyOn(await getDriver(NODE_ID), 'streamLogs');
    disk.mockImplementationOnce(async () => {
      controller.abort();
      return 0;
    });
    await expect(
      getTool('diagnose_crash')!.run(
        { serverId: SERVER_ID },
        { principal, signal: controller.signal, actorName: 'operator', logger: silentLogger() },
      ),
    ).rejects.toBeDefined();
    expect(usage.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(disk.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(stream).not.toHaveBeenCalled();
  });
});
