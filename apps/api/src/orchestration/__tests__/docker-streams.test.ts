import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Deferred } from '../../lib/async.js';
import { DRIVER_LABELS } from '../driver.js';
import { DockerDriver } from '../docker.js';

const logs = '/containers/game/logs';
const image = '/images/create';
const servers = new Set<ReturnType<typeof createServer>>();
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.clear();
});

async function engine(
  handle: (url: URL, response: ServerResponse) => void,
  tty = false,
  startedAt?: string,
  intercept?: string,
) {
  const calls: URL[] = [];
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, 'http://localhost');
    calls.push(url);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === intercept) handle(url, res);
    else if (intercept && url.pathname === '/info') res.end('{}');
    else if (url.pathname === '/containers/json') res.end(JSON.stringify([{ Id: 'game' }]));
    else if (url.pathname === '/containers/game/json')
      res.end(
        JSON.stringify({
          Id: 'game',
          Config: { Tty: tty, Labels: { [DRIVER_LABELS.blueprint]: 'minecraft-java' } },
          State: { Running: true, Status: 'running', StartedAt: startedAt },
        }),
      );
    else handle(url, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.add(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  const driver = new DockerDriver({
    nodeId: 'nod_streams',
    endpoint: `tcp://127.0.0.1:${address.port}`,
  });
  return { driver, calls };
}

function stdout(text: string) {
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([header, Buffer.from(text)]);
}

describe('a Docker daemon streaming to Platter', () => {
  it('attributes only complete current-boot messages to the inspected Docker container', async () => {
    const startedAt = '2026-10-17T11:22:33.100000123Z';
    const { driver } = await engine(
      (_url, res) =>
        res.end(
          stdout(
            '2026-10-17T11:20:33.123Z Previous boot\n' +
              '2026-10-17T11:22:34.123Z Current boot\n' +
              '2026-10-17T11:22:35.123Z Interrupted line',
          ),
        ),
      false,
      startedAt,
    );
    const rows = [];
    for await (const line of driver.streamLogs('srv_pack', { tail: 100 })) rows.push(line.boot);
    expect(rows).toEqual([undefined, { id: 'game', startedAt }, undefined]);
  });
  it('streams even a finite history before its response ends', async () => {
    const response = new Deferred<ServerResponse>();
    const { driver, calls } = await engine((_url, res) => {
      response.resolve(res);
      res.write(stdout('2026-10-17T11:22:33.123Z First line\n'));
    });
    const iterator = driver
      .streamLogs('srv_test', {
        follow: false,
        tail: 3,
        signal: AbortSignal.timeout(3000),
      })
      [Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ value: { content: 'First line' } });
    const query = calls.find((url) => url.pathname === logs)!.searchParams;
    expect(query.get('follow')).toBe('false');
    expect(query.get('tail')).toBe('3');
    expect(query.get('timestamps')).toBe('true');
    (await response.promise).end(stdout('Last line'));
    await expect(iterator.next()).resolves.toMatchObject({ value: { content: 'Last line' } });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it('preserves TTY output and an explicit zero tail', async () => {
    const { driver, calls } = await engine((_url, res) => res.end('240 🐢\r\n'), true);
    const rows = [];
    for await (const line of driver.streamLogs('srv_tty', { tail: 0 })) rows.push(line.content);
    expect(rows).toEqual(['240 🐢']);
    const query = calls.at(-1)!.searchParams;
    expect(query.get('tail')).toBe('0');
    expect(query.get('follow')).toBe('true');
  });

  it('cancels a waiting follower and never limits reconnects to the last 100 rows', async () => {
    const opened = new Deferred<void>();
    const closed = new Deferred<void>();
    const { driver, calls } = await engine((_url, res) => {
      res.on('close', () => closed.resolve());
      res.flushHeaders();
      opened.resolve();
    });
    const controller = new AbortController();
    const since = new Date('2026-11-12T14:15:16.678Z');
    const iterator = driver
      .streamLogs('srv_resume', { since, signal: controller.signal })
      [Symbol.asyncIterator]();
    const pending = iterator.next();
    await opened.promise;
    const query = calls.at(-1)!.searchParams;
    expect(query.get('tail')).toBe('all');
    expect(query.get('since')).toBe(String(Math.floor(since.getTime() / 1000)));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ done: true });
    await closed.promise;
  });

  it('shares in-progress downloads, but checks the tag again after completion', async () => {
    const { driver, calls } = await engine((_url, res) => {
      const initial = Buffer.from(
        '{"id":"A","status":"Préparation","progressDetail":{"current":1,"total":4}}\n',
      );
      const cut = initial.indexOf('é') + 1;
      res.write(initial.subarray(0, cut));
      res.write(initial.subarray(cut));
      res.write('{"id":"B","progressDetail":{"current":3,"total":4}}\r\n');
      res.end('{"id":"A","progressDetail":{"current":4,"total":4}}');
    });
    const first = vi.fn();
    const second = vi.fn();
    const broken = vi.fn(() => {
      throw new Error('closed listener');
    });
    await Promise.all(
      [first, second, broken].map((watch) => driver.pullImage('test/image:1', watch)),
    );
    expect(calls.map((url) => url.pathname)).toEqual([image]);
    expect(first).toHaveBeenCalledWith({ status: 'Préparation', progress: 0.25 });
    expect(first.mock.calls).toEqual(second.mock.calls);
    expect(first).toHaveBeenLastCalledWith({ status: 'Pulling', progress: 7 / 8 });
    expect(broken).toHaveBeenCalledOnce();
    await driver.pullImage('test/image:1');
    expect(calls).toHaveLength(2);
  });

  it('fails every waiter on an unsuccessful pull, then permits a fresh retry', async () => {
    const bodies = ['{"error":"image not found"}\n', '{"status":"ok"}\n'];
    const { driver, calls } = await engine((_url, res) => res.end(bodies.shift()));
    const waits = [driver.pullImage('test/image:latest'), driver.pullImage('test/image:latest')];
    await Promise.all(
      waits.map(async (result) => expect(result).rejects.toThrow('image not found')),
    );
    await driver.pullImage('test/image:latest');
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['{"unfinished":"', 'unreadable'],
    ['x'.repeat(65537), 'oversized'],
    ['{"errorDetail":{"message":"denied"}}\n', 'could not be pulled'],
  ])('does not accept malformed progress response %#', async (body, message) => {
    const { driver } = await engine((_url, res) => res.end(body));
    await expect(driver.pullImage('test/image:latest')).rejects.toThrow(message);
  });
});

it.each([
  ['usage', '/containers/json'],
  ['usage', '/containers/game/stats'],
  ['diskUsage', '/containers/game/json'],
] as const)(
  'aborts a stalled %s response at %s and closes its transport',
  async (method, path) => {
    const opened = new Deferred<void>();
    const closed = new Deferred<void>();
    const { driver, calls } = await engine(
      (_url, res) => {
        res.on('close', () => closed.resolve());
        res.write('{');
        opened.resolve();
      },
      false,
      undefined,
      path,
    );
    const controller = new AbortController();
    const read = driver[method]('srv_test', controller.signal);
    await opened.promise;
    controller.abort();
    await expect(read).rejects.toBeDefined();
    await closed.promise;
    expect(calls.at(-1)?.pathname).toBe(path);
  },
  5000,
);

it('never starts a probe container or game process on a passive disk request', async () => {
  const { driver, calls } = await engine((_url, res) => res.end('{}'));
  const probe = vi.spyOn(driver, 'dataMountStatus');
  const exec = vi.spyOn(driver, 'exec');
  await expect(driver.diskUsage('srv_test', undefined, { passive: true })).rejects.toThrow(
    /verified/,
  );
  expect(probe).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
  expect(calls.map((url) => url.pathname)).toEqual(['/containers/json', '/containers/game/json']);
});

it.each(['/version', '/info'])(
  'closes a stalled host health socket at %s',
  async (path) => {
    const opened = new Deferred<void>();
    const closed = new Deferred<void>();
    const { driver, calls } = await engine((url, res) => {
      if (url.pathname !== path) {
        res.end(JSON.stringify({ Version: 'test' }));
        return;
      }
      res.on('close', () => closed.resolve());
      res.write('{');
      opened.resolve();
    });
    const controller = new AbortController();
    const read = driver.health(controller.signal);
    await opened.promise;
    controller.abort();
    await expect(read).resolves.toMatchObject({ reachable: false, containersRunning: null });
    await closed.promise;
    expect(calls.at(-1)?.pathname).toBe(path);
  },
  5000,
);

const realCounters = {
  cpu_stats: { cpu_usage: { total_usage: 2 }, system_cpu_usage: 1000, online_cpus: 1 },
  precpu_stats: { cpu_usage: { total_usage: 1 }, system_cpu_usage: 900 },
  memory_stats: { limit: 1024, usage: 512 },
  networks: { eth0: { rx_bytes: 100, tx_bytes: 50 } },
};
const enabled = { OSType: 'linux', CgroupDriver: 'systemd', MemoryLimit: true, CpuCfsQuota: true };
const disabled = { OSType: 'linux', CgroupDriver: 'none', MemoryLimit: false, CpuCfsQuota: false };
const expectedCounters = {
  memoryBytes: 512,
  cpuPercent: 1,
  networkRxBytes: 100,
  networkTxBytes: 50,
};

it.each([
  [{}, []],
  [enabled, []],
  [{ ...enabled, MemoryLimit: false }, ['memory_limit_unsupported']],
  [{ ...enabled, CpuCfsQuota: false }, ['cpu_quota_unsupported']],
  [
    { ...enabled, CpuCfsQuota: false, MemoryLimit: false },
    ['memory_limit_unsupported', 'cpu_quota_unsupported'],
  ],
  [{ ...disabled, OSType: 'windows' }, []],
] as const)(
  'keeps valid readings when capabilities are missing or limits unsupported (%j)',
  async (info, resourceWarnings) => {
    const { driver, calls } = await engine((url, res) => {
      res.end(
        JSON.stringify(
          url.pathname === '/info'
            ? info
            : url.pathname === '/version'
              ? { Version: 'test' }
              : realCounters,
        ),
      );
    });
    expect(await driver.health()).toMatchObject({ reachable: true, error: null, resourceWarnings });
    expect(await driver.usage('srv_test')).toMatchObject(expectedCounters);
    expect(calls.filter((c) => c.pathname === '/info')).toHaveLength(1);
  },
);

it('shares one probe before first health, excludes ancestor counters, expires and rechecks per driver', async () => {
  let info = disabled;
  const { driver, calls } = await engine((url, res) => {
    res.end(
      JSON.stringify(
        url.pathname === '/info'
          ? info
          : url.pathname === '/version'
            ? { Version: 'test' }
            : realCounters,
      ),
    );
  });
  const second = await engine((url, res) =>
    res.end(JSON.stringify(url.pathname === '/info' ? enabled : realCounters)),
  );
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const batch = await Promise.all(Array.from({ length: 64 }, (_, i) => driver.usage('srv_' + i)));
    expect(batch.every((r) => r === null)).toBe(true);
    expect(calls.map((c) => c.pathname)).toEqual(['/info']);
    expect(await second.driver.usage('srv_test')).toMatchObject(expectedCounters);
    expect(await driver.health()).toMatchObject({
      reachable: true,
      error: null,
      resourceWarnings: ['cgroups_disabled'],
    });
    info = enabled;
    clock.mockReturnValue(30_999);
    expect(await driver.usage('srv_test')).toBeNull();
    expect(calls.filter((c) => c.pathname === '/info')).toHaveLength(2);
    clock.mockReturnValue(31_001);
    expect(await driver.usage('srv_test')).toMatchObject(expectedCounters);
    expect(calls.filter((c) => c.pathname === '/info')).toHaveLength(3);
  } finally {
    clock.mockRestore();
  }
});

it('limits failed daemon probes and never treats a transport failure as a complete reading', async () => {
  const { driver, calls } = await engine((url, res) => {
    if (calls.length === 1) {
      res.statusCode = 500;
      res.end('{}');
      return;
    }
    res.end(JSON.stringify(url.pathname === '/info' ? enabled : realCounters));
  });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    expect(await driver.usage('srv_test')).toBeNull();
    expect(await driver.usage('srv_test')).toBeNull();
    expect(calls.map((c) => c.pathname)).toEqual(['/info']);
    clock.mockReturnValue(5001);
    expect(await driver.usage('srv_test')).toMatchObject(expectedCounters);
  } finally {
    clock.mockRestore();
  }
});

it('cancels a shared accounting probe on final disconnect and allows a fresh attempt', async () => {
  const opened = new Deferred<void>(),
    closed = new Deferred<void>();
  const { driver, calls } = await engine((url, res) => {
    if (calls.length !== 1) {
      res.end(JSON.stringify(url.pathname === '/info' ? enabled : realCounters));
      return;
    }
    res.on('close', () => closed.resolve());
    res.write('{');
    opened.resolve();
  });
  const first = new AbortController(),
    last = new AbortController();
  const a = driver.usage('srv_a', first.signal),
    b = driver.usage('srv_b', last.signal);
  await opened.promise;
  first.abort();
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls.map((c) => c.pathname)).toEqual(['/info']);
  last.abort();
  await expect(b).rejects.toMatchObject({ name: 'AbortError' });
  await closed.promise;
  expect(await driver.usage('srv_test')).toMatchObject(expectedCounters);
}, 5000);

it('discards in-flight stats after a health probe detects that cgroups were disabled', async () => {
  let info = enabled;
  const delayed = new Deferred<ServerResponse>();
  const { driver } = await engine((url, res) => {
    if (url.pathname.endsWith('/stats')) {
      delayed.resolve(res);
      return;
    }
    res.end(JSON.stringify(url.pathname === '/info' ? info : { Version: 'test' }));
  });
  const read = driver.usage('srv_test');
  const reply = await delayed.promise;
  info = disabled;
  expect(await driver.health()).toMatchObject({ resourceWarnings: ['cgroups_disabled'] });
  reply.end(JSON.stringify(realCounters));
  expect(await read).toBeNull();
}, 5000);
