import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { writeNativeFile } from '../file-stream.js';

vi.mock('node:child_process', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  spawn: vi.fn(),
}));

it('keeps the acknowledgement channel open if a client leaves after the commit frame', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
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
