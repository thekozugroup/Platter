import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { API_PREFIX, serverDiagnosticsSchema } from '@platter/shared';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import type {
  ContainerState,
  DriverLogLine,
  OrchestrationDriver,
} from '../../orchestration/driver.js';
import { getDriver } from '../../orchestration/registry.js';
import { generateApiKey } from '../../plugins/auth.js';
import { getServerDiagnostics } from '../../services/diagnostics.js';
import { analyzeLogs } from '../../services/log-analysis.js';
import {
  apiKeyHeaders,
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
  type TestUser,
} from '../helpers.js';

const id = 'srv_LogCheck';
const url = `${API_PREFIX}/servers/${id}/diagnostics`;
const startedAt = '2026-01-10T00:00:00.650Z';
const timestamp = new Date('2026-01-10T00:00:01Z');
const timestampText = timestamp.toISOString();
const stopped: ContainerState = {
  exists: true,
  id: 'runtime-a',
  running: false,
  state: 'exited',
  startedAt,
  finishedAt: '2026-01-10T00:00:10Z',
  exitCode: 137,
  restarting: false,
  oomKilled: false,
};
const example = 'java.lang.OutOfMemoryError: Java heap space';
const row = (content: string, data: Partial<DriverLogLine> = {}): DriverLogLine => ({
  stream: 'stderr',
  content,
  timestamp,
  ...data,
});
let address = 0;
let app: FastifyInstance;
let owner: TestUser;
let driver: OrchestrationDriver;

beforeAll(async () => {
  app = await buildTestApp();
});
beforeEach(async () => {
  address++;
  const nodeId = await ensureTestNode();
  owner = await createTestUser();
  await prisma.server.create({
    data: {
      id,
      nodeId,
      ownerId: owner.id,
      name: 'Check',
      status: 'crashed',
      blueprintKey: 'minecraft-java',
      containerId: stopped.id,
      startedAt: new Date(startedAt),
      lastExitCode: 137,
      memoryMb: 2048,
      diskMb: 16_384,
      cpuCores: 2,
    },
  });
  driver = await getDriver(nodeId);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

const check = (headers = authHeaders(owner)) =>
  app.inject({ method: 'GET', url, headers, remoteAddress: '192.0.2.' + address });
function replay(lines: DriverLogLine[]) {
  return vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
    yield* lines;
  });
}

it('requires console.read before inspecting Docker, even for a key belonging to an owner', async () => {
  const inspect = vi.spyOn(driver, 'inspect');
  const { token, prefix, tokenHash } = generateApiKey();
  const key = await prisma.apiKey.create({
    data: {
      id: newId('key'),
      userId: owner.id,
      name: 'read',
      prefix,
      tokenHash,
      scopes: '["server.view"]',
    },
  });
  expect((await check({})).statusCode).toBe(401);
  expect((await check(apiKeyHeaders(token))).statusCode).toBe(403);
  expect(inspect).not.toHaveBeenCalled();
  await prisma.apiKey.update({ where: { id: key.id }, data: { scopes: '["console.read"]' } });
  expect((await check(apiKeyHeaders(token))).json()).toMatchObject({
    state: 'no_container',
    container: null,
    findings: [],
  });
  expect(inspect).toHaveBeenCalledOnce();
});

it('only returns current, complete messages as catalog text with timestamps and no raw evidence', async () => {
  vi.spyOn(driver, 'inspect').mockResolvedValue(stopped);
  const logs = replay([
    row('java.net.BindException: Address already in use', {
      timestamp: new Date(Date.parse(startedAt) - 1),
    }),
    row('Failed to load plugin /private/secret-token.jar'),
    row('java.net.BindException: Address already in use', { timestamp: new Date(startedAt) }),
    row('java.net.BindException: Address already in use', { incomplete: true }),
    row('<Player> java.lang.OutOfMemoryError: Java heap space'),
    row('java.lang.UnsupportedClassVersionError: Hidden (class file version 69.0)', {
      wrapped: true,
    }),
    row('x'.repeat(2001)),
    row('private save path', { timestamp: new Date(NaN) }),
    row(example),
    row(example, { stream: 'stdout' }),
  ]);
  const response = await check();
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(logs).toHaveBeenCalledWith(
    id,
    expect.objectContaining({ follow: false, tail: 500, since: new Date(startedAt) }),
  );
  expect(response.body).not.toMatch(
    /runtime-a|secret-token|private|Hidden|<Player>|java\.lang|BindException/,
  );
  const report = serverDiagnosticsSchema.parse(response.json());
  expect(report).toMatchObject({
    serverId: id,
    state: 'available',
    linesRead: 4,
    partial: true,
    container: { startedAt, running: false, exitCode: 137, oomKilled: false },
    findings: [{ code: 'jvm_out_of_memory', timestamp: timestampText, stream: 'stdout' }],
  });
});

it('distinguishes a confirmed memory kill with an empty tail from a disabled log driver', async () => {
  vi.spyOn(driver, 'inspect').mockResolvedValue({ ...stopped, oomKilled: true });
  const logs = replay([]);
  expect((await check()).json()).toMatchObject({
    state: 'empty',
    container: { oomKilled: true },
    linesRead: 0,
    findings: [],
  });
  logs.mockImplementationOnce(async function* () {
    yield row(example);
    throw new Error('daemon error /private/path');
  });
  const response = await check();
  expect(response.body).not.toContain('private');
  expect(response.json()).toMatchObject({
    state: 'unavailable',
    container: { oomKilled: true },
    findings: [],
  });
});

it('withholds stale exit information on running containers and closes history at 500 lines', async () => {
  vi.spyOn(driver, 'inspect').mockResolvedValue({
    ...stopped,
    state: 'running',
    running: true,
    oomKilled: true,
  });
  let reads = 0;
  let closed = false;
  vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
    try {
      while (reads++ < 510) yield row('Normal output');
    } finally {
      closed = true;
    }
  });
  expect((await check()).json()).toMatchObject({
    state: 'available',
    partial: true,
    linesRead: 500,
    findings: [],
    container: { running: true, finishedAt: null, exitCode: null, oomKilled: false },
  });
  expect(reads).toBe(500);
  expect(closed).toBe(true);
});

it.each(['boot', 'replacement', 'new run', 'server change'])(
  'rejects mixed history after a %s',
  async (change) => {
    const inspect = vi.spyOn(driver, 'inspect').mockResolvedValue(stopped);
    if (change === 'replacement') inspect.mockResolvedValue({ ...stopped, id: 'runtime-b' });
    if (change === 'new run')
      inspect
        .mockResolvedValueOnce(stopped)
        .mockResolvedValue({ ...stopped, startedAt: timestampText });
    vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
      if (change === 'server change')
        await prisma.server.update({ where: { id }, data: { containerId: null } });
      yield row(
        example,
        change === 'boot' ? { boot: { id: 'runtime-a', startedAt: timestampText } } : {},
      );
    });
    const response = await check();
    expect(response.statusCode).toBe(409);
    expect(response.body).not.toContain('jvm_out_of_memory');
  },
);

it.each(['logout', 'lost grant', 'key revoked'])(
  'verifies access after a delayed tail on %s',
  async (change) => {
    const user = await createTestUser('member');
    const grant = await prisma.serverSubuser.create({
      data: { id: newId('sub'), userId: user.id, serverId: id, permissions: '["console.read"]' },
    });
    const { token, prefix, tokenHash } = generateApiKey();
    const key = await prisma.apiKey.create({
      data: {
        id: newId('key'),
        userId: user.id,
        prefix,
        tokenHash,
        name: 'key',
        scopes: '["console.read"]',
      },
    });
    vi.spyOn(driver, 'inspect').mockResolvedValue(stopped);
    const logs = vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
      if (change === 'logout')
        await prisma.session.updateMany({
          where: { userId: user.id },
          data: { revokedAt: new Date() },
        });
      if (change === 'lost grant') await prisma.serverSubuser.delete({ where: { id: grant.id } });
      if (change === 'key revoked') await prisma.apiKey.delete({ where: { id: key.id } });
      yield row(example);
    });
    const response = await check(
      change === 'key revoked' ? apiKeyHeaders(token) : authHeaders(user),
    );
    expect(logs).toHaveBeenCalledOnce();
    expect(response.statusCode).toBe(change === 'lost grant' ? 403 : 401);
    expect(response.body).not.toContain('jvm_out_of_memory');
  },
);

it('propagates disconnects to a pending container inspection and never opens a log stream', async () => {
  const controller = new AbortController();
  const server = await prisma.server.findUniqueOrThrow({ where: { id } });
  const logs = vi.spyOn(driver, 'streamLogs');
  let cancelled: boolean | undefined;
  vi.spyOn(driver, 'inspect').mockImplementation(async (_, signal) => {
    controller.abort();
    cancelled = signal?.aborted;
    return stopped;
  });
  await expect(
    getServerDiagnostics(server, null, app.log, controller.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancelled).toBe(true);
  expect(logs).not.toHaveBeenCalled();
});

it('does not report a synthetic exit for a container that has never started', async () => {
  vi.spyOn(driver, 'inspect').mockResolvedValue({
    ...stopped,
    state: 'created',
    startedAt: '0001-01-01T00:00:00Z',
    exitCode: 0,
  });
  const logs = vi.spyOn(driver, 'streamLogs');
  expect((await check()).json()).toMatchObject({
    state: 'empty',
    container: { exitCode: null, startedAt: null, finishedAt: null, oomKilled: false },
  });
  expect(logs).not.toHaveBeenCalled();
});

it('limits log checks before Docker work starts', async () => {
  const inspect = vi.spyOn(driver, 'inspect');
  for (let i = 0; i < 12; i++) expect((await check()).statusCode).toBe(200);
  expect((await check()).statusCode).toBe(429);
  expect(inspect).toHaveBeenCalledTimes(12);
});

it('bounds JSON escape expansion and preserves the original index of the latest signature', async () => {
  const rows = Array.from({ length: 499 }, () => row('\u0001'.repeat(2000)));
  rows.push(row(example));
  const result = await analyzeLogs('minecraft-java', rows, new AbortController().signal);
  expect(result.skipped).toBeGreaterThan(0);
  expect(result.findings).toMatchObject([{ code: 'jvm_out_of_memory', line: 499 }]);
});

it('keeps the newest complete message after Docker wraps earlier records', async () => {
  vi.spyOn(driver, 'inspect').mockResolvedValue(stopped);
  const wrapped = row('x'.repeat(2000), { wrapped: true });
  replay([...Array<DriverLogLine>(500).fill(wrapped), row(example)]);
  const answer = await check();
  expect(answer.statusCode).toBe(200);
  expect(answer.json()).toMatchObject({
    state: 'available',
    partial: true,
    linesRead: 1,
    findings: [{ code: 'jvm_out_of_memory' }],
  });
});

it('caps the bytes spent looking past wrapped output and closes history', async () => {
  vi.spyOn(driver, 'inspect').mockResolvedValue(stopped);
  const wrapped = row('界'.repeat(2000), { wrapped: true });
  let reads = 0;
  let closed = false;
  vi.spyOn(driver, 'streamLogs').mockImplementation(async function* () {
    try {
      while (reads++ < 5000) yield wrapped;
    } finally {
      closed = true;
    }
  });
  expect((await check()).json()).toMatchObject({ partial: true, linesRead: 0, findings: [] });
  expect(reads).toBe(Math.floor((8 * 1024 * 1024) / 6000) + 1);
  expect(closed).toBe(true);
});

it('retains busy slots until underlying reads close and leaves room for console history', async () => {
  const { withConsoleRead } = await import('../../services/diagnostics.js');
  const controller = new AbortController();
  const fresh = new AbortController();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started = vi.fn(async () => pending);
  const optional = () => withConsoleRead(controller.signal, started, { resources: true });
  const held = Promise.allSettled([optional(), optional()]);
  try {
    await expect(optional()).rejects.toMatchObject({ code: 'rate_limited' });
    controller.abort();
    expect((await held).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    await expect(withConsoleRead(fresh.signal, started, { resources: true })).rejects.toMatchObject(
      { code: 'rate_limited' },
    );
    expect(started).toHaveBeenCalledTimes(2);
    expect(await withConsoleRead(fresh.signal, async () => 42)).toBe(42);
  } finally {
    finish();
  }
});
