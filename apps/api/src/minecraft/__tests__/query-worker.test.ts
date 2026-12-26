import type * as Processes from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import * as native from '../../lib/native.js';
import { closeAllQueries, tryQueryBasic } from '../query.js';

const children = vi.hoisted(() => new Set<Processes.ChildProcess>());
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof Processes>();
  return {
    ...actual,
    spawn(command: string, args: string[], options: Processes.SpawnOptions) {
      const child = actual.spawn(command, args, options);
      if (args.includes('--stream')) children.add(child);
      return child;
    },
  };
});

const socket = () => createSocket('udp4');
let peer: ReturnType<typeof socket>;
afterEach(async () => {
  await closeAllQueries();
  peer?.close();
  vi.restoreAllMocks();
  children.clear();
});

async function endpoint() {
  peer = socket();
  peer.bind(0, '127.0.0.1');
  await once(peer, 'listening');
  return { host: '127.0.0.1', port: peer.address().port };
}

function answer() {
  let online = 0;
  peer.on('message', (packet, from) => {
    const data =
      packet[2] === 9
        ? Buffer.from('42\0')
        : Buffer.concat([
            Buffer.from(['Title', 'SMP', 'map', ++online, '300', ''].join('\0')),
            Buffer.from([0xdd, 0x63]),
            Buffer.from('127.0.0.1\0'),
          ]);
    peer.send(Buffer.concat([packet.subarray(2, 7), data]), from.port, from.address);
  });
}

it('reuses a healthy process, then replaces a dead idle process without replaying data', async () => {
  const options = await endpoint();
  answer();
  for (const onlinePlayers of [1, 2, 3]) {
    expect(await tryQueryBasic(options)).toMatchObject({ ok: true, stat: { onlinePlayers } });
  }
  expect(children.size).toBe(1);
  const child = [...children][0]!;
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
  expect(await tryQueryBasic(options)).toMatchObject({ ok: true, stat: { onlinePlayers: 4 } });
  expect(children.size).toBe(2);
});

it('rejects an interrupted read and recovers with a clean process', async () => {
  const options = await endpoint();
  const sent = once(peer, 'message');
  const interrupted = tryQueryBasic(options);
  await sent;
  [...children][0]!.kill('SIGKILL');
  expect(await interrupted).toMatchObject({ ok: false, reason: 'unreachable' });
  answer();
  expect(await tryQueryBasic(options)).toMatchObject({ ok: true, stat: { onlinePlayers: 1 } });
  expect(children.size).toBe(2);
});

it('drains active and queued reads on shutdown, including eight blocked game sockets', async () => {
  const options = await endpoint();
  let packets = 0;
  const started = new Promise<void>((resolve) => {
    peer.on('message', () => {
      if (++packets === 8) resolve();
    });
  });
  const pending = Array.from({ length: 24 }, () => tryQueryBasic({ ...options, timeoutMs: 5000 }));
  await started;
  await closeAllQueries();
  expect(await Promise.all(pending)).toEqual(Array(24).fill({ ok: false, reason: 'timeout' }));
  expect(packets).toBe(8);
  expect(children.size).toBe(8);
  expect([...children].every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(
    true,
  );
});

it('recovers after the worker executable was unavailable', async () => {
  const options = await endpoint();
  const binary = vi.spyOn(native, 'nativeExecutable').mockReturnValue('/missing/platter-query');
  expect(await tryQueryBasic(options)).toMatchObject({ ok: false, reason: 'unreachable' });
  binary.mockRestore();
  answer();
  expect(await tryQueryBasic(options)).toMatchObject({ ok: true, stat: { onlinePlayers: 1 } });
});
