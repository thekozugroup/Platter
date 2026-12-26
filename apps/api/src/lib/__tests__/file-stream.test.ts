import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { readNativeFile, UnconfirmedWrite, writeNativeFile } from '../file-stream.js';

vi.mock('node:child_process', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  spawn: vi.fn(),
}));

function worker() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

it('keeps the acknowledgement channel open if a client leaves after the commit frame', async () => {
  const child = worker();
  const controller = new AbortController();
  const data = { sizeBytes: 4, mode: '0600', modifiedMs: 1000, text: true };
  const chunks: Buffer[] = [];
  child.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = once(child.stdin, 'finish');
  const result = writeNativeFile(
    { root: '/servers/srv_test', path: 'note', createOnly: true },
    'note',
    controller.signal,
  );
  await finished;
  expect(Buffer.concat(chunks).subarray(-4)).toEqual(Buffer.alloc(4));
  controller.abort();
  expect(child.stdout.destroyed).toBe(false);
  child.stdout.end(JSON.stringify({ ok: true, data }) + '\n');
  child.emit('close', 0);
  await expect(result).resolves.toEqual(data);
  expect(child.kill).not.toHaveBeenCalled();
});

it('bounds a stalled acknowledgement without reporting a definite rejection', async () => {
  vi.useFakeTimers();
  try {
    const child = worker();
    child.stdin.resume();
    const finished = once(child.stdin, 'finish');
    const result = writeNativeFile(
      { root: '/servers/srv_test', path: 'note', createOnly: true },
      'text',
    );
    const check = expect(result).rejects.toBeInstanceOf(UnconfirmedWrite);
    await finished;
    await vi.advanceTimersByTimeAsync(300_001);
    const stopped = child.stdout.destroyed;
    await vi.advanceTimersByTimeAsync(5_001);
    child.emit('close', null);
    await check;
    expect(stopped).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  } finally {
    vi.useRealTimers();
  }
});

it('distinguishes a lost acknowledgement from a verified rejection', async () => {
  for (const lost of [false, true]) {
    const child = worker();
    const finished = once(child.stdin, 'finish');
    child.stdin.resume();
    const result = writeNativeFile(
      { root: '/servers/srv_test', path: 'note', createOnly: true },
      'text',
    );
    await finished;
    if (lost) child.stdout.end();
    else child.stdout.end('{"ok":false,"code":"conflict","message":"File changed."}\n');
    child.emit('close', lost ? 1 : 0);
    if (lost) await expect(result).rejects.toBeInstanceOf(UnconfirmedWrite);
    else await expect(result).rejects.toMatchObject({ code: 'conflict' });
  }
});

const checkedRead = { checksum: 'a'.repeat(64), sizeBytes: 4 };
const oldHeader = '{"ok":true,"data":{"sizeBytes":4,"bytes":4}}\n';
const resultLine =
  JSON.stringify({ ok: true, data: { sizeBytes: 4, bytes: 4, sha256: checkedRead.checksum } }) +
  '\n';

it('rejects an older worker that did not acknowledge preflight', async () => {
  const child = worker();
  child.stdin.resume();
  const incoming = readNativeFile('/', 'backup', null, undefined, checkedRead);
  await once(child.stdin, 'finish');
  child.stdout.end(oldHeader + 'data');
  child.emit('close', 0);
  await expect(incoming).rejects.toMatchObject({ code: 'service_unavailable' });
});

it('parses split and coalesced checksum progress without consuming any attachment bytes', async () => {
  const child = worker();
  const onCheck = vi.fn();
  child.stdin.resume();
  const incoming = readNativeFile('/', 'backup', null, undefined, { ...checkedRead, onCheck });
  await once(child.stdin, 'finish');
  child.stdout.write('{"check');
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.end('ing":1}\n{"checking":4}\n' + resultLine + '\n{}a');
  child.emit('close', 0);
  const result = await incoming;
  const bytes: Buffer[] = [];
  for await (const chunk of result.stream) bytes.push(chunk as Buffer);
  expect(Buffer.concat(bytes)).toEqual(Buffer.from('\n{}a'));
  expect(onCheck.mock.calls).toEqual([
    [0, 4],
    [1, 4],
    [4, 4],
  ]);
});

it.each([
  '{"checking":0}',
  '{"checking":2}\n{"checking":1}',
  '{"checking":2}\n{"checking":2}',
  '{"checking":5}',
  '{"checking":1,"extra":""}',
  '{"checking":9007199254740992}',
  '{"checking":1.2}',
  '{"checking":"3"}',
  'a'.repeat(16 * 1024 + 1),
])('refuses invalid progress record %# before exposing a stream', async (line) => {
  const child = worker();
  child.stdin.resume();
  const incoming = readNativeFile('/', 'backup', null, undefined, checkedRead);
  await once(child.stdin, 'finish');
  child.stdout.end(line + '\n' + resultLine + 'data');
  child.emit('close', 0);
  await expect(incoming).rejects.toMatchObject({ code: 'service_unavailable' });
});

it('does not accept checksum progress for ordinary file downloads', async () => {
  const child = worker();
  child.stdin.resume();
  const incoming = readNativeFile('/', 'unrelated', null);
  await once(child.stdin, 'finish');
  child.stdout.end('{"checking":3}\n' + resultLine + 'data');
  child.emit('close', 0);
  await expect(incoming).rejects.toMatchObject({ code: 'service_unavailable' });
});

it('refreshes the idle deadline on backup progress, then preserves a native checksum failure', async () => {
  vi.useFakeTimers();
  try {
    const child = worker();
    child.stdin.resume();
    const incoming = readNativeFile('/', 'backup', null, undefined, checkedRead);
    await once(child.stdin, 'finish');
    await vi.advanceTimersByTimeAsync(110_000);
    child.stdout.write('{"checking":2}\n');
    await vi.advanceTimersByTimeAsync(110_000);
    expect(child.stdout.destroyed).toBe(false);
    child.stdout.end('{"ok":false,"code":"conflict","message":"Bad checksum."}\n');
    child.emit('close', 1);
    await expect(incoming).rejects.toMatchObject({ code: 'conflict' });
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
