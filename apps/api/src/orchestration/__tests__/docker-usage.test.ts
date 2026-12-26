import { inspect } from 'node:util';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Deferred } from '../../lib/async.js';
import { DockerDriver } from '../docker.js';

const servers = new Set<ReturnType<typeof createServer>>();
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.clear();
});

const timestamp = (ms: number) => new Date(ms).toISOString();
async function engine() {
  const state = {
    clock: 10_000,
    read: 10_000,
    start: 1_000,
    id: 'game',
    running: true,
    // A full read measures 100% in the last second. With 5s between
    // calls, that same burst plus 4s idle should average 20%.
    total: 2_000,
    cores: 4,
    system: 40_000,
    supported: true,
    ignoreOption: false,
    missingPrior: false,
    omitId: false,
    calls: [] as string[],
    intercept: undefined as ((request: string, response: ServerResponse) => boolean) | undefined,
  };
  vi.spyOn(performance, 'now').mockImplementation(() => state.clock);
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    const reply = (data: unknown) => res.end(JSON.stringify(data));
    if (url.pathname === '/info')
      return reply({ CgroupDriver: state.supported ? 'systemd' : 'none', OSType: 'linux' });
    if (url.pathname === '/version') return reply({ Version: '28.0' });
    if (url.pathname === '/containers/json') return reply([{ Id: state.id }]);
    const id = url.pathname.split('/')[2];
    const single = url.searchParams.get('one-shot') === 'true';
    const operation = url.pathname.endsWith('/json') ? 'inspect' : single ? 'single' : 'full';
    state.calls.push(operation);
    if (state.intercept?.(operation, res)) return;
    if (id !== state.id) {
      res.statusCode = 404;
      return reply({ message: 'container removed' });
    }
    if (operation === 'inspect')
      return reply({
        Id: id,
        State: {
          Running: state.running,
          Status: state.running ? 'running' : 'exited',
          StartedAt: timestamp(state.start),
        },
      });
    return reply({
      id: state.omitId ? undefined : id,
      read: timestamp(state.read),
      preread: timestamp(state.read - 1000),
      cpu_stats: {
        cpu_usage: { total_usage: state.total },
        system_cpu_usage: state.system,
        online_cpus: state.cores,
      },
      precpu_stats:
        state.missingPrior || (single && !state.ignoreOption)
          ? {}
          : {
              cpu_usage: { total_usage: state.total - 1000 },
              system_cpu_usage: state.system - 4000,
            },
      memory_stats: { usage: state.read, limit: 1024 ** 3 },
      networks: { eth0: { rx_bytes: state.read } },
    });
  });
  servers.add(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no loopback address');
  const driver = () =>
    new DockerDriver({ nodeId: 'nod_sampling', endpoint: 'tcp://127.0.0.1:' + address.port });
  function advance(ms = 5000, burst = 1000) {
    state.clock += ms;
    state.read += ms;
    state.system += ms * 4;
    state.total += burst;
  }
  const first = driver();
  const sample = (signal?: AbortSignal) => first.usage('srv_game', signal);
  return { state, advance, first, driver, sample };
}

describe('Docker CPU sampling across requests', () => {
  it('keeps the first read intact, then averages real deltas and reads the latest memory and network', async () => {
    const { state, advance, sample } = await engine();
    expect(await sample()).toMatchObject({ cpuPercent: 100, memoryBytes: 10000 });
    advance();
    expect(await sample()).toMatchObject({
      cpuPercent: 20,
      memoryBytes: 15000,
      networkRxBytes: 15000,
    });
    advance(1000, 0);
    expect(await sample()).toMatchObject({ cpuPercent: 0, memoryBytes: 16000 });
    advance(20000);
    expect(await sample()).toMatchObject({ cpuPercent: 5 });
    expect(state.calls).toEqual([
      'full',
      'single',
      'inspect',
      'single',
      'inspect',
      'single',
      'inspect',
    ]);
  });
  it('keeps an absent CPU unknown on cold or unpaired measurements and seeds a later interval', async () => {
    const { state, sample, advance } = await engine();
    state.missingPrior = true;
    expect(await sample()).toMatchObject({
      cpuPercent: null,
      memoryBytes: 10000,
      networkRxBytes: 10000,
    });
    advance();
    expect(await sample()).toMatchObject({ cpuPercent: 20 });
    expect(state.calls).toEqual(['full', 'single', 'inspect']);
  });
  it('takes a cold single reading for capacity without substituting it for a full reading', async () => {
    const { state, first, sample, advance } = await engine();
    const partial = () => first.usage('srv_game', undefined, { allowPartialCpu: true });
    const [node, server] = await Promise.all([partial(), sample()]);
    expect(node).toMatchObject({ cpuPercent: null, memoryBytes: 10000 });
    expect(server).toMatchObject({ cpuPercent: 100, memoryBytes: 10000 });
    advance();
    expect(await partial()).toMatchObject({ cpuPercent: 20 });
    expect(state.calls.filter((op) => op === 'full')).toHaveLength(1);
    expect(state.calls.filter((op) => op === 'inspect')).toHaveLength(1);
  });
  it.each(['length', 'stream'])(
    'abandons oversized inspection (%s) and avoids repeated inspection',
    async (kind) => {
      const { state, sample, advance } = await engine();
      await sample();
      const closed = new Deferred<void>();
      state.intercept = (operation, res) => {
        if (operation !== 'inspect') return false;
        res.once('close', () => closed.resolve());
        if (kind === 'length') res.setHeader('Content-Length', 8 * 1024 * 1024);
        res.write(kind === 'length' ? ' ' : Buffer.alloc(64 * 1024 + 1));
        return true;
      };
      advance();
      expect(await sample()).toMatchObject({ cpuPercent: 100 });
      await closed.promise;
      advance();
      expect(await sample()).toMatchObject({ cpuPercent: 100 });
      expect(state.calls).toEqual(['full', 'single', 'inspect', 'full', 'full']);
      state.intercept = undefined;
      state.id = 'new-game';
      expect(await sample()).toMatchObject({ cpuPercent: 100 });
      advance();
      expect(await sample()).toMatchObject({ cpuPercent: 20 });
    },
  );
  it.each(['stream', 'error', 'syntax'])(
    'bounds and suppresses unexpected statistics bodies (%s)',
    async (kind) => {
      const { state, sample } = await engine();
      const closed = new Deferred<void>();
      state.intercept = (_operation, res) => {
        res.once('close', () => closed.resolve());
        if (kind === 'error') res.statusCode = 500;
        if (kind === 'syntax') res.end('SYNTHETIC-PRIVATE');
        else res.write('SYNTHETIC-PRIVATE'.padEnd(256 * 1024 + 1, ' '));
        return true;
      };
      const failure: unknown = await sample().catch((reason: unknown) => reason);
      expect(failure).toBeInstanceOf(Error);
      expect(inspect(failure)).not.toContain('SYNTHETIC-PRIVATE');
      await closed.promise;
    },
  );
  it('keeps an eligible interval when an interactive poll finishes just before the fleet scan', async () => {
    const { state, first, sample, advance } = await engine();
    const capacity = () => first.usage('srv_game', undefined, { allowPartialCpu: true });
    expect(await capacity()).toMatchObject({ cpuPercent: null });
    advance();
    expect(await sample()).toMatchObject({ cpuPercent: 20 });
    advance(250, 0);
    expect(await capacity()).toMatchObject({ cpuPercent: 19.05 });
    // The earlier counter remains subject to the same boot check.
    state.start = 14000;
    advance(250, 0);
    expect(await capacity()).toMatchObject({ cpuPercent: null });
    expect(state.calls.filter((op) => op === 'inspect')).toHaveLength(3);
  });
  it('falls back to regular pairs when the engine omits its physical identity', async () => {
    const { state, first, advance } = await engine();
    state.omitId = true;
    const capacity = () => first.usage('srv_game', undefined, { allowPartialCpu: true });
    expect(await capacity()).toMatchObject({ cpuPercent: null, memoryBytes: 10000 });
    advance();
    expect(await capacity()).toMatchObject({ cpuPercent: 100, memoryBytes: 15000 });
    expect(state.calls).toEqual(['single', 'full']);
  });
  it.each(['timeout', 'failure', 'reset'])(
    'preserves fleet memory on an inspection %s without blocking future requests',
    async (mode) => {
      const { state, first, advance, sample } = await engine();
      await sample();
      const closed = new Deferred<void>();
      state.intercept = (request, res) => {
        if (request !== 'inspect') return false;
        res.once('close', () => closed.resolve());
        if (mode === 'reset') res.write('{', () => res.destroy());
        else if (mode === 'failure') {
          res.statusCode = 500;
          res.end('{}');
        } else res.write('{');
        return true;
      };
      advance();
      const capacity = () =>
        first.usage('srv_game', AbortSignal.timeout(4000), { allowPartialCpu: true });
      expect(await capacity()).toMatchObject({
        cpuPercent: null,
        memoryBytes: 15000,
        networkRxBytes: 15000,
      });
      await closed.promise;
      advance();
      expect(await sample()).toMatchObject({ cpuPercent: 100 });
      expect(state.calls).toEqual(['full', 'single', 'inspect', 'full']);
    },
  );
  it('uses full reads outside the local interval and when daemon time drifts', async () => {
    const { state, advance, sample } = await engine();
    await sample();
    advance(999);
    await sample();
    advance(20001);
    await sample();
    advance();
    state.read += 16000;
    await sample();
    advance();
    state.read -= 4001;
    await sample();
    expect(state.calls).toEqual(['full', 'full', 'full', 'single', 'full', 'single', 'full']);
  });
  it('never shares a baseline with a new driver or a recreated container', async () => {
    const { state, advance, sample, driver } = await engine();
    await sample();
    advance();
    expect(await driver().usage('srv_game')).toMatchObject({ cpuPercent: 100 });
    state.id = 'replacement';
    expect(await sample()).toMatchObject({ cpuPercent: 100 });
    expect(state.calls).toEqual(['full', 'full', 'single', 'full']);
  });
  it('checks same-id restarts even if the new total is higher and refuses stopped samples', async () => {
    const { state, advance, sample } = await engine();
    await sample();
    advance();
    state.start = 12000;
    expect(await sample()).toMatchObject({ cpuPercent: 100 });
    advance();
    state.running = false;
    expect(await sample()).toBeNull();
    expect(state.calls).toEqual(['full', 'single', 'inspect', 'full', 'single', 'inspect']);
  });
  it('falls back to Docker on reset or topology change', async () => {
    const { state, advance, sample } = await engine();
    await sample();
    advance();
    state.total = 1500;
    expect(await sample()).toMatchObject({ cpuPercent: 100 });
    advance();
    state.cores = 8;
    expect(await sample()).toMatchObject({ cpuPercent: 200 });
    advance();
    state.system = 30000;
    expect(await sample()).toMatchObject({ cpuPercent: 200 });
    expect(state.calls).toEqual(['full', 'single', 'full', 'single', 'full', 'single', 'full']);
  });
  it.each(['ignore', 'reject', 'restricted'])(
    'respects legacy or restricted Docker behavior (%s)',
    async (mode) => {
      const { state, advance, sample } = await engine();
      await sample();
      advance();
      state.ignoreOption = mode === 'ignore';
      state.intercept = (request, res) => {
        if (
          (mode === 'reject' && request === 'single') ||
          (mode === 'restricted' && request === 'inspect')
        ) {
          res.statusCode = mode === 'reject' ? 400 : 403;
          res.end('{}');
          return true;
        }
        return false;
      };
      expect(await sample()).toMatchObject({ cpuPercent: 100 });
      advance();
      expect(await sample()).toMatchObject({ cpuPercent: 100 });
      expect(state.calls.filter((op) => op === 'single')).toHaveLength(1);
      expect(state.calls.at(-1)).toBe('full');
    },
  );
  it.each([
    ['single', false],
    ['single', true],
    ['inspect', false],
    ['inspect', true],
  ] as const)(
    'aborts an in-flight %s (headers sent %s) and preserves the last completed baseline',
    async (mode, streaming) => {
      const { state, advance, sample } = await engine();
      await sample();
      advance();
      const pending = new Deferred<void>();
      const closed = new Deferred<void>();
      state.intercept = (request, res) => {
        if (request !== mode) return false;
        res.once('close', () => closed.resolve());
        if (streaming) res.write('{');
        pending.resolve();
        return true;
      };
      const controller = new AbortController();
      const result = sample(controller.signal);
      await pending.promise;
      controller.abort();
      await expect(result).rejects.toThrow();
      await closed.promise;
      state.intercept = undefined;
      advance(5000, 0);
      expect(await sample()).toMatchObject({ cpuPercent: 10 });
      expect(state.calls.filter((op) => op === 'full')).toHaveLength(1);
    },
  );
  it('invalidates pending and cached counters across a change in daemon accounting', async () => {
    const { state, advance, sample, first } = await engine();
    await sample();
    advance();
    const inspection = new Deferred<ServerResponse>();
    state.intercept = (operation, res) => {
      if (operation !== 'inspect') return false;
      inspection.resolve(res);
      return true;
    };
    const late = sample();
    const pending = await inspection.promise;
    state.intercept = undefined;
    state.supported = false;
    expect(await first.health()).toMatchObject({ resourceWarnings: ['cgroups_disabled'] });
    expect(await sample()).toBeNull();
    state.supported = true;
    await first.health();
    pending.end(
      JSON.stringify({
        Id: state.id,
        State: { Running: true, Status: 'running', StartedAt: timestamp(state.start) },
      }),
    );
    expect(await late).toBeNull();
    advance();
    expect(await sample()).toMatchObject({ cpuPercent: 100 });
    expect(state.calls).toEqual(['full', 'single', 'inspect', 'full']);
  });
  it('drops a late result and keeps the newest sample for the following interval', async () => {
    const { state, advance, sample } = await engine();
    await sample();
    advance();
    const inspection = new Deferred<ServerResponse>();
    state.intercept = (operation, res) => {
      if (operation !== 'inspect') return false;
      inspection.resolve(res);
      return true;
    };
    const late = sample();
    const pending = await inspection.promise;
    state.intercept = undefined;
    advance(5000, 0);
    expect(await sample()).toMatchObject({ cpuPercent: 10 });
    pending.end(
      JSON.stringify({
        Id: state.id,
        State: { Running: true, Status: 'running', StartedAt: timestamp(state.start) },
      }),
    );
    expect(await late).toBeNull();
    advance();
    expect(await sample()).toMatchObject({ cpuPercent: 20 });
  });
});
