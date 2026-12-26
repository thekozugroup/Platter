import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatterError } from '@platter/shared';
import * as timers from '../../lib/async.js';
import { DockerDriver } from '../docker.js';

const id = 'srv_commands';
const sockets = new Set<Duplex>();
let server: ReturnType<typeof createServer>;
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.restoreAllMocks();
});

const lookup = '/containers/json';
const create = '/containers/game/exec';
const start = '/exec/task/start';
const inspect = '/exec/task/json';
const attach = '/containers/game/attach';

async function engine(stall?: string) {
  const calls: string[] = [];
  const writes: string[] = [];
  let blocked: Duplex | undefined;
  const path = (url: string) => new URL(url, 'http://localhost').pathname;
  server = createServer((req, res) => {
    const action = path(req.url!);
    req.resume();
    calls.push(action);
    if (action === stall) {
      blocked = req.socket;
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (action === lookup) res.end(JSON.stringify([{ Id: 'game' }]));
    else if (action === create) res.end(JSON.stringify({ Id: 'task' }));
    else if (action === inspect && stall !== 'lost') {
      res.end(JSON.stringify({ Running: false, ExitCode: 0 }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'gone' }));
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket) => {
    const action = path(req.url!);
    calls.push(action);
    socket.resume();
    socket.on('end', () => socket.destroy());
    if (action === stall) {
      blocked = socket;
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    if (action === attach) {
      socket.on('data', (data: Buffer) => writes.push(data.toString()));
    } else if (stall === 'output') {
      blocked = socket;
    } else {
      const data = Buffer.from('12 /data\n');
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(data.length, 4);
      socket.end(Buffer.concat([header, data]));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test listener');
  const driver = new DockerDriver({
    nodeId: 'nod_commands',
    endpoint: 'tcp://127.0.0.1:' + address.port,
  });
  return { driver, calls, writes, blocked: () => blocked };
}

describe('Docker command deadlines', () => {
  it.each([
    ['stdin', lookup],
    ['stdin', attach],
    ['exec', lookup],
    ['exec', create],
    ['exec', start],
    ['exec', 'output'],
    ['exec', inspect],
  ])('aborts %s during %s and closes the request', async (kind, stage) => {
    const daemon = await engine(stage);
    // Trigger one actual deadline after the daemon reaches the target phase.
    // Do not assume localhost responds within a few milliseconds in CI.
    const expire = new timers.Deferred<never>();
    const deadline = vi
      .spyOn(timers, 'withTimeout')
      .mockImplementation(<T>(work: Promise<T>) => Promise.race([work, expire.promise]));
    const pending =
      kind === 'exec'
        ? daemon.driver.exec(id, ['du', '-sb', '/data'], { timeoutMs: 7654 })
        : daemon.driver.writeStdin(id, 'save-off');
    const result = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(daemon.blocked()).toBeDefined());
    expect(deadline).toHaveBeenCalledTimes(1);
    expect(deadline.mock.calls[0]?.[1]).toBe(kind === 'exec' ? 7654 : 5000);
    const requests = [...daemon.calls];
    expire.reject(new PlatterError('service_unavailable', 'timeout'));
    expect(await result).toMatchObject({ code: 'service_unavailable' });
    await vi.waitFor(() => expect(daemon.blocked()?.destroyed).toBe(true));
    expect(daemon.calls).toEqual(requests);
    expect(daemon.writes).toEqual([]);
  });

  it('never replays a started command when its exit status disappears', async () => {
    const { driver, calls } = await engine('lost');
    await expect(driver.exec(id, ['status'])).rejects.toMatchObject({
      code: 'driver_error',
    });
    expect(calls).toEqual([lookup, create, start, inspect]);
  });

  it('reads multiplexed exec output and writes a single line on the next attach', async () => {
    const { driver, calls, writes } = await engine();
    await expect(driver.exec(id, ['du', '-sb', '/data'])).resolves.toEqual({
      exitCode: 0,
      stdout: '12 /data',
      stderr: '',
    });
    await driver.writeStdin(id, 'save-on');
    await vi.waitFor(() => expect(writes.join('')).toBe('save-on\n'));
    expect(calls).toEqual([lookup, create, start, inspect, attach]);
  });
});
