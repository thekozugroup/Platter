import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flushSamples,
  pruneOldSamples,
  recordSample,
  resetTimeseriesState,
} from '../../services/timeseries.js';
import { MockDriver } from '../../orchestration/mock.js';
import { API_PREFIX, LIMITS } from '@platter/shared';
import {
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
  resetDatabase,
} from '../helpers.js';

/**
 * The wiring test: does the assembled application actually work?
 *
 * Every other suite tests one module against its own fixtures. This one proves the parts
 * are connected — that the routes are registered under the prefixes the client expects,
 * that `requireServerAccess` is on the routes that need it, and that a create really does
 * reach the driver. It is the test that would have caught `routes/servers.ts` being an
 * empty placeholder while `services/servers.ts` was complete.
 */

let app: FastifyInstance;
let nodeId: string;

const BASE = API_PREFIX;

beforeAll(async () => {
  app = await buildTestApp();
});

afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

/**
 * The node is recreated per test rather than once, because `resetDatabase` truncates it
 * along with everything else — a `beforeAll` node would silently vanish after the first
 * test in the file and every later create would fail on a missing node.
 */
beforeEach(async () => {
  nodeId = await ensureTestNode();
});

afterEach(async () => {
  await resetDatabase();
});

/** The minimum a Paper server needs: the EULA, which has no default by design. */
function paperBody(name = 'Test Paper') {
  return {
    name,
    blueprintKey: 'minecraft-java',
    nodeId,
    variables: { EULA: 'true', TYPE: 'PAPER', VERSION: '1.21.4' },
    limits: { memoryMb: 2048 },
    startOnCreate: false,
  };
}

/**
 * Polls the real endpoint until the server reaches a status. The mock driver emits its
 * boot lines on a wall-clock timer, so the transition to `running` is genuinely
 * asynchronous — exactly as it is against Docker.
 */
async function waitForStatus(
  user: { accessToken: string },
  serverId: string,
  wanted: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let seen = 'unknown';
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(user),
    });
    seen = response.json().status;
    if (seen === wanted) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`server stayed at "${seen}" instead of reaching "${wanted}"`);
}

describe('route registration', () => {
  it('mounts every module the client depends on', () => {
    const table = app.printRoutes({ commonPrefix: false });
    for (const path of [
      `${BASE}/servers`,
      `${BASE}/blueprints`,
      `${BASE}/system/health`,
      `${BASE}/mcp`,
      `${BASE}/network/zone`,
      '/ws/servers/:serverId/console',
    ]) {
      expect(table, `${path} is not registered`).toContain(path);
    }
  });

  it('serves the console websocket outside the API prefix', () => {
    // The browser client hardcodes `/ws/...` against the origin. Mounting it under the
    // REST prefix compiles, registers and is completely unreachable.
    const table = app.printRoutes({ commonPrefix: false });
    expect(table).toContain('/ws/servers/:serverId/console');
    expect(table).not.toContain(`${BASE}/ws/servers`);
  });
});

describe('authentication', () => {
  it('refuses an unauthenticated list', async () => {
    const response = await app.inject({ method: 'GET', url: `${BASE}/servers` });
    expect(response.statusCode).toBe(401);
  });

  it('accepts a bearer token', async () => {
    const user = await createTestUser('owner');
    const response = await app.inject({
      method: 'GET',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: [], meta: { total: 0 } });
  });

  it('logs in with the real password hash', async () => {
    const user = await createTestUser('owner');
    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/auth/login`,
      payload: { email: user.email, password: user.password },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().accessToken).toEqual(expect.any(String));
  });
});

describe('blueprints', () => {
  it('lists the catalogue and resolves Minecraft server types', async () => {
    const user = await createTestUser('owner');
    const list = await app.inject({
      method: 'GET',
      url: `${BASE}/blueprints`,
      headers: authHeaders(user),
    });
    expect(list.statusCode).toBe(200);
    const keys = list.json().data.map((entry: { key: string }) => entry.key);
    expect(keys).toContain('minecraft-java');

    const detail = await app.inject({
      method: 'GET',
      url: `${BASE}/blueprints/minecraft-java`,
      headers: authHeaders(user),
    });
    expect(detail.statusCode).toBe(200);
    const type = detail.json().variables.find((v: { key: string }) => v.key === 'TYPE');
    const options = type.options.map((o: { value: string }) => o.value);
    expect(options).toEqual(expect.arrayContaining(['PAPER', 'VANILLA', 'FABRIC', 'FORGE']));
  });
});

describe('monitoring history over HTTP', () => {
  afterEach(resetTimeseriesState);

  it('includes recent readings in long charts and chooses a retained tier for old windows', async () => {
    const owner = authHeaders(await createTestUser('owner'));
    const viewer = await createTestUser('member');
    const created = await app.inject({
      method: 'POST',
      url: BASE + '/servers',
      headers: owner,
      payload: paperBody(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const root = BASE + '/servers/' + id;
    const read = (query: Record<string, string>) =>
      app.inject({ url: root + '/metrics/cpu', headers: authHeaders(viewer), query });
    expect((await read({ range: '6h' })).statusCode).toBe(404);
    const grant = await app.inject({
      method: 'POST',
      url: root + '/subusers',
      headers: owner,
      payload: { email: viewer.email, permissions: ['server.view'] },
    });
    expect(grant.statusCode, grant.body).toBe(201);

    // Align all three tiers and give the two recent raw buckets different sample counts.
    const hour = 3_600_000;
    const recent = Math.floor(Date.now() / 300_000) * 300_000 - 600_000;
    const middle = recent - 4 * hour;
    const oldest = recent - 72 * hour;
    const iso = (ms: number) => new Date(ms).toISOString();
    recordSample(id, 'cpu', 20, new Date(oldest));
    recordSample(id, 'cpu', 12, new Date(middle));
    recordSample(id, 'cpu', 4, new Date(recent));
    recordSample(id, 'cpu', 8, new Date(recent + 5_000));
    recordSample(id, 'cpu', 18, new Date(recent + 20_000));
    await flushSamples();
    await pruneOldSamples();

    const first = { timestamp: iso(oldest), avg: 20, samples: 1 };
    const second = { timestamp: iso(middle), avg: 12, samples: 1 };
    const last = { timestamp: iso(recent), avg: 10, min: 4, max: 18, samples: 3 };
    for (const range of ['6h', '24h', '7d']) {
      const response = await read({ range });
      expect(response.statusCode, response.body).toBe(200);
      expect.soft(response.json(), range).toMatchObject({
        serverId: id,
        metric: 'cpu',
        resolution: range === '7d' ? '5m' : '1m',
        points: range === '7d' ? [first, second, last] : [second, last],
      });
    }
    const window = { from: iso(oldest - 300_000), to: iso(oldest + 300_000) };
    expect
      .soft((await read(window)).json())
      .toMatchObject({ ...window, resolution: '5m', points: [first] });
    expect((await read({ ...window, resolution: '1m' })).json()).toMatchObject({
      ...window,
      resolution: '1m',
      points: [],
    });
  });
});

describe('file manager over HTTP', () => {
  it('round trips a full-size UTF-8 edit and refuses stale saves', async () => {
    const headers = authHeaders(await createTestUser('owner'));
    const server = await app.inject({
      method: 'POST',
      url: BASE + '/servers',
      headers,
      payload: paperBody(),
    });
    expect(server.statusCode, server.body).toBe(201);
    const url = BASE + '/servers/' + server.json().id + '/files/content';
    const path = 'notes.txt';
    const read = () => app.inject({ url: url + '?path=' + path, headers });
    const save = (content: string, ifSha256?: string, createOnly = false) =>
      app.inject({ method: 'PUT', url, headers, payload: { path, content, ifSha256, createOnly } });

    const content = '😀'.repeat(LIMITS.maxFileEditBytes / 4);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const first = await save(content, undefined, true);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ sha256, sizeBytes: LIMITS.maxFileEditBytes });
    const loaded = await read();
    expect(loaded.statusCode).toBe(200);
    expect(loaded.json()).toMatchObject({ sha256, editable: true, truncated: false, content });

    expect((await save(content + '!', sha256)).statusCode).toBe(413);
    expect((await save('a'.repeat(LIMITS.maxFileEditBytes + 1), sha256)).statusCode).toBe(413);
    expect((await save('wrong', sha256, true)).statusCode).toBe(422);
    expect((await save('wrong', 'invalid')).statusCode).toBe(422);
    const next = await save('newer', sha256);
    expect(next.statusCode, next.body).toBe(200);
    const stale = await save('older', sha256);
    expect(stale.statusCode, stale.body).toBe(409);
    expect((await read()).json()).toMatchObject({ sha256: next.json().sha256, content: 'newer' });
  });

  it('escapes editor content and refuses to complete JSON when its source fails', async () => {
    const owner = authHeaders(await createTestUser('owner'));
    const created = await app.inject({
      method: 'POST',
      url: BASE + '/servers',
      headers: owner,
      payload: paperBody(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const url = BASE + '/servers/' + created.json().id + '/files/content';
    const path = 'notes.txt';
    const read = (headers = owner) => app.inject({ url, headers, query: { path } });
    const content = '\uFEFF' + 'a'.repeat(65532) + '🎒\n\r\t\\"},"editable":false,"secret":"x';
    const saved = await app.inject({
      method: 'PUT',
      url,
      headers: owner,
      payload: { path, content },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await read(authHeaders(await createTestUser('member')))).statusCode).toBe(404);
    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.json()).toEqual({
      path,
      content,
      sizeBytes: Buffer.byteLength(content),
      mimeType: 'text/plain',
      sha256: saved.json().sha256,
      truncated: false,
      editable: true,
    });

    const bridge = await import('../../lib/file-stream.js');
    const stream = Readable.from(
      (async function* () {
        yield Buffer.from('"unfinished"');
        await setImmediate();
        throw new Error('lost worker acknowledgement');
      })(),
    );
    const failed = vi.spyOn(bridge, 'readNativeFile').mockResolvedValueOnce({
      sizeBytes: 10,
      bytes: 10,
      stream,
    });
    try {
      await expect(read()).rejects.toThrow();
      expect(failed).toHaveBeenCalledTimes(1);
      expect(stream.destroyed).toBe(true);
    } finally {
      failed.mockRestore();
    }
    expect((await read()).json().content).toBe(content);
  });

  it('archives only authorized files and reports conflicts without stopping the game', async () => {
    const owner = await createTestUser('owner');
    const headers = authHeaders(owner);
    const created = await app.inject({
      method: 'POST',
      url: BASE + '/servers',
      headers,
      payload: paperBody(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id;
    const lifecycle = await import('../../services/lifecycle.js');
    await lifecycle.installServer(id);
    await waitForStatus(owner, id, 'running');
    const server = BASE + '/servers/' + id;
    const base = server + '/files';
    const outsider = authHeaders(await createTestUser('member'));
    const saved = await app.inject({
      method: 'PUT',
      url: base + '/content',
      headers,
      payload: { path: 'notes.txt', content: 'original' },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const compress = (auth = headers) =>
      app.inject({
        method: 'POST',
        url: base + '/compress',
        headers: auth,
        payload: { paths: ['notes.txt'], destination: 'notes.tar.gz' },
      });
    const extract = (auth = headers) =>
      app.inject({
        method: 'POST',
        url: base + '/extract',
        headers: auth,
        payload: { path: 'notes.tar.gz', destination: 'copy' },
      });
    expect((await compress(outsider)).statusCode).toBe(404);
    const archive = await compress();
    expect(archive.statusCode, archive.body).toBe(201);
    expect(archive.json()).toMatchObject({ type: 'file', path: 'notes.tar.gz', editable: false });
    expect((await compress()).statusCode).toBe(409);
    expect((await extract(outsider)).statusCode).toBe(404);
    const copy = await extract();
    expect(copy.statusCode, copy.body).toBe(200);
    expect(copy.json()).toMatchObject({ type: 'directory', path: 'copy' });
    expect((await extract()).statusCode).toBe(409);
    const downloaded = await app.inject({ url: base + '/download?path=copy/notes.txt', headers });
    expect(downloaded.body).toBe('original');
    expect((await app.inject({ url: server, headers })).json().status).toBe('running');
  });

  it('paginates filtered results and makes replacement an explicit choice', async () => {
    const user = await createTestUser('owner');
    const headers = authHeaders(user);
    const server = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers,
      payload: paperBody(),
    });
    expect(server.statusCode).toBe(201);
    const { id } = server.json();
    const base = `${BASE}/servers/${id}/files`;
    const empty = await app.inject({ url: base + '?limit=10', headers });
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toMatchObject({ total: 0, entries: [] });
    const create = (path: string, content: string) =>
      app.inject({
        method: 'PUT',
        url: base + '/content',
        headers,
        payload: { path, content, createOnly: true },
      });
    for (const name of ['mine10.txt', 'Mine2.txt', 'other.txt']) {
      const first = await create(name, 'original');
      expect(first.statusCode, first.body).toBe(200);
    }
    const list = await app.inject({
      url: base + '?limit=1&offset=1&search=mine&sort=name&direction=asc',
      headers,
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toMatchObject({
      total: 2,
      offset: 1,
      limit: 1,
      unavailable: 0,
      entries: [{ name: 'mine10.txt', editable: true }],
    });
    for (const bad of [
      'limit=0',
      'limit=201',
      'offset=-1',
      'offset=1000001',
      'sort=../name',
      'direction=up',
      'search=' + 'x'.repeat(129),
    ]) {
      const response = await app.inject({ url: base + '?' + bad, headers });
      expect(response.statusCode).toBe(422);
    }
    expect((await create('Mine2.txt', '')).statusCode).toBe(409);

    const upload = (createOnly: string) =>
      app.inject({
        method: 'POST',
        url: base + '/upload?createOnly=' + createOnly,
        headers: { ...headers, 'content-type': 'multipart/form-data; boundary=PlatterTest' },
        payload:
          '--PlatterTest\r\nContent-Disposition: form-data; name="file"; filename="Mine2.txt"\r\nContent-Type: text/plain\r\n\r\nnew content\r\n--PlatterTest--\r\n',
      });
    expect((await upload('true')).statusCode).toBe(409);
    expect((await upload('maybe')).statusCode).toBe(422);
    const read = () => app.inject({ url: base + '/download?path=Mine2.txt', headers });
    expect((await read()).body).toBe('original');
    const replacement = await upload('false');
    expect(replacement.statusCode, replacement.body).toBe(201);
    expect((await read()).body).toBe('new content');
    // Operator-provided files survive the first install and game boot.
    const lifecycle = await import('../../services/lifecycle.js');
    await lifecycle.installServer(id);
    await waitForStatus(user, id, 'running');
    expect((await read()).body).toBe('new content');
  });
});

describe('server lifecycle over HTTP', () => {
  it('creates, starts, commands and deletes a server', async () => {
    const user = await createTestUser('owner');

    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      payload: paperBody(),
    });
    expect(created.statusCode).toBe(201);
    const server = created.json();
    expect(server.status).toBe('provisioning');
    // Ports come from the allocator, not from the request.
    expect(server.allocations.length).toBeGreaterThan(0);
    expect(server.allocations.some((a: { primary: boolean }) => a.primary)).toBe(true);

    // Install through the same lifecycle the routes use. `autoStart` defaults to true, so
    // a successful install starts the server itself — asking for a start on top of that is
    // an `invalid_state`, which is the behaviour, not a bug.
    const lifecycle = await import('../../services/lifecycle.js');
    await lifecycle.installServer(server.id);
    await waitForStatus(user, server.id, 'running');

    // A command only reaches the container once the game is up.
    const command = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${server.id}/command`,
      headers: authHeaders(user),
      payload: { command: 'say hello' },
    });
    expect(command.statusCode).toBe(202);
    expect(command.json()).toEqual({ accepted: true });

    const stats = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${server.id}/stats`,
      headers: authHeaders(user),
    });
    expect(stats.statusCode).toBe(200);
    expect(stats.json().serverId).toBe(server.id);

    // Regression: minecraft-java stops with `stop` on stdin and a 120s timeout, and
    // `stopInternal` polls `inspect` until the container exits. A driver that recorded the
    // command without acting on it made every graceful stop block for the whole timeout —
    // the request simply never came back. This must complete in seconds, not minutes.
    const stopStarted = Date.now();
    const stopped = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${server.id}/power`,
      headers: authHeaders(user),
      payload: { action: 'stop' },
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().status).toBe('offline');
    expect(stopped.json().lastExitCode).toBe(0);
    expect(Date.now() - stopStarted).toBeLessThan(15_000);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `${BASE}/servers/${server.id}`,
      headers: authHeaders(user),
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ id: server.id, deleted: true });

    const gone = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${server.id}`,
      headers: authHeaders(user),
    });
    expect(gone.statusCode).toBe(404);
  });

  it('rejects a power action the current status forbids', async () => {
    const user = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      payload: paperBody('Never Installed'),
    });
    const server = created.json();

    // `provisioning` permits only `start`, which installs — see ALLOWED_POWER_ACTIONS.
    for (const action of ['stop', 'restart', 'kill'] as const) {
      const response = await app.inject({
        method: 'POST',
        url: `${BASE}/servers/${server.id}/power`,
        headers: authHeaders(user),
        payload: { action },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('invalid_state');
    }
  });

  it('installs and boots a server created with startOnCreate off', async () => {
    const user = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      payload: paperBody('Set Up Later'),
    });
    const server = created.json();
    expect(server.status).toBe('provisioning');

    // Without this, `provisioning` is a dead end reachable straight from the create
    // endpoint: reinstall refuses the status outright and nothing else can install it.
    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${server.id}/power`,
      headers: authHeaders(user),
      payload: { action: 'start' },
    });
    expect(response.statusCode).toBe(200);
    expect(['starting', 'running']).toContain(response.json().status);
  });

  it('validates the blueprint variables it was given', async () => {
    const user = await createTestUser('owner');
    const response = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      // EULA is required and has no default; a server without it could never boot.
      payload: { ...paperBody('No EULA'), variables: { TYPE: 'PAPER' } },
    });
    expect(response.statusCode).toBe(422);
    expect(Object.keys(response.json().error.details)).toContain('variables.EULA');
  });
});

describe('per-server authorisation', () => {
  it('hides another member’s server behind a 404, not a 403', async () => {
    const alice = await createTestUser('member');
    const bob = await createTestUser('member');

    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(alice),
      payload: paperBody("Alice's"),
    });
    expect(created.statusCode).toBe(201);
    const server = created.json();

    const peek = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${server.id}`,
      headers: authHeaders(bob),
    });
    // A 403 would confirm the id exists. This is the whole reason for the rule.
    expect(peek.statusCode).toBe(404);

    const list = await app.inject({
      method: 'GET',
      url: `${BASE}/servers`,
      headers: authHeaders(bob),
    });
    expect(list.json().meta.total).toBe(0);
  });

  it('enforces the power action’s own permission, not just server.view', async () => {
    const alice = await createTestUser('member');
    const bob = await createTestUser('member');

    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(alice),
      payload: paperBody('Shared'),
    });
    const server = created.json();

    // Bob may look, but holds no power grant at all.
    const invited = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${server.id}/subusers`,
      headers: authHeaders(alice),
      payload: { email: bob.email, permissions: ['server.view'] },
    });
    expect(invited.statusCode).toBe(201);

    const visible = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${server.id}`,
      headers: authHeaders(bob),
    });
    expect(visible.statusCode).toBe(200);

    const power = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${server.id}/power`,
      headers: authHeaders(bob),
      payload: { action: 'start' },
    });
    expect(power.statusCode).toBe(403);
  });
});

describe('the address a player is shown', () => {
  it('is the connect string on the card, the detail and the network tab alike', async () => {
    const user = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      payload: paperBody('Creative Build'),
    });
    const serverId = created.json().id as string;

    // A real (non-`.local`) zone is the operator's own DNS, so the hostname is presented as
    // live — which is what makes the friendly form the answer rather than the IP fallback.
    const zoned = await app.inject({
      method: 'PUT',
      url: `${BASE}/network/zone`,
      headers: authHeaders(user),
      payload: { zone: 'games.example.com' },
    });
    expect(zoned.statusCode).toBe(200);

    const network = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}/network`,
      headers: authHeaders(user),
    });
    const expected = network.json().connectString as string;
    expect(expected).toContain('creative-build.games.example.com');

    const detail = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(user),
    });
    expect(detail.json().connectString).toBe(expected);

    const list = await app.inject({
      method: 'GET',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
    });
    expect(list.json().data[0].primaryAddress).toBe(expected);
  });

  it('never puts a bind address where a connect address belongs', async () => {
    const user = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      payload: paperBody('Bind Check'),
    });
    const serverId = created.json().id as string;

    const detail = await app.inject({
      method: 'GET',
      url: `${BASE}/servers/${serverId}`,
      headers: authHeaders(user),
    });
    const list = await app.inject({
      method: 'GET',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
    });

    // `0.0.0.0` is a listen address. Handing it to someone under a "copy this" button is
    // worse than showing nothing, because it looks like it should work.
    expect(detail.json().connectString).not.toContain('0.0.0.0');
    expect(list.json().data[0].primaryAddress).not.toContain('0.0.0.0');
  });
});

describe('system', () => {
  it('answers health without credentials', async () => {
    const response = await app.inject({ method: 'GET', url: `${BASE}/system/health` });
    expect(response.statusCode).toBe(200);
  });

  it('requires admin for the Prometheus endpoint', async () => {
    const member = await createTestUser('member');
    const denied = await app.inject({
      method: 'GET',
      url: `${BASE}/system/metrics`,
      headers: authHeaders(member),
    });
    expect(denied.statusCode).toBe(403);

    const admin = await createTestUser('admin');
    const allowed = await app.inject({
      method: 'GET',
      url: `${BASE}/system/metrics`,
      headers: authHeaders(admin),
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body).toContain('platter_');
  });
});

describe('error envelopes', () => {
  /**
   * Regression: `routes/proposals.ts` declares `409: approvalOutcomeSchema` and
   * `/system/ready` declares `503: readinessSchema`. Fastify serialises a reply against
   * `schema.response[statusCode]`, so before `sendError` bypassed that, every PlatterError
   * mapping to one of those codes was validated against the route's *success* shape,
   * failed, and came back as a 500 "internal error" with the real cause discarded.
   */
  it('returns a real error envelope on a route that declares a body for that status', async () => {
    const user = await createTestUser('owner');
    const created = await app.inject({
      method: 'POST',
      url: `${BASE}/servers`,
      headers: authHeaders(user),
      payload: paperBody('Proposal Host'),
    });
    const server = created.json();

    // No such proposal -> notFound (404) through the same handler.
    const missing = await app.inject({
      method: 'POST',
      url: `${BASE}/servers/${server.id}/proposals/mpr_does_not_exist/approve`,
      headers: authHeaders(user),
      payload: {},
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('not_found');
    expect(missing.json().error.message).not.toBe('Something went wrong on our side.');
  });

  it('requires shared storage for readiness and keeps daemon details private', async () => {
    const ready = () => app.inject({ method: 'GET', url: `${BASE}/system/ready` });
    expect((await ready()).statusCode).toBe(200);
    const mount = vi
      .spyOn(MockDriver.prototype, 'assertDataMount')
      .mockRejectedValue(new Error('private directory /test/misconfigured-host'));
    try {
      for (let i = 0; i < 2; i++) {
        const response = await ready();
        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({
          ok: false,
          checks: {
            database: { ok: true },
            nodes: { ok: false, error: expect.stringContaining('storage') },
          },
        });
        expect(response.body).not.toContain('misconfigured-host');
      }
      expect(mount).toHaveBeenCalledTimes(1);
    } finally {
      mount.mockRestore();
    }
  });

  it('answers an unknown route with the standard envelope', async () => {
    const response = await app.inject({ method: 'GET', url: `${BASE}/nope` });
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toMatchObject({ code: 'not_found' });
  });
});
