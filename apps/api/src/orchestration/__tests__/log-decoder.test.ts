import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { LIMITS } from '@platter/shared';
import { LogDecoder, collectExecOutput } from '../log-decoder.js';
import type { DriverLogLine } from '../driver.js';

const stamp = '2026-12-11T16:22:33.987123456Z ';
const frame = (kind: number, body: string | Buffer, size = Buffer.byteLength(body)) => {
  const header = Buffer.alloc(8);
  header[0] = kind;
  header.writeUInt32BE(size, 4);
  return Buffer.concat([header, Buffer.from(body)]);
};
function decode(chunks: Buffer[], raw = false) {
  const decoder = new LogDecoder(raw);
  const lines: DriverLogLine[] = [];
  for (const chunk of chunks) lines.push(...decoder.push(chunk));
  lines.push(...decoder.flush());
  return lines;
}

describe('Docker output', () => {
  it('reassembles UTF-8 split across packets and interleaved stdout and stderr frames', () => {
    const bytes = Buffer.from('🌲\r\n');
    const data = Buffer.concat([
      frame(1, stamp),
      frame(1, bytes.subarray(0, 2)),
      frame(2, 'Début '),
      frame(1, ''),
      frame(1, bytes.subarray(2)),
      frame(2, '界'),
    ]);
    const lines = decode(Array.from(data, (byte) => Buffer.from([byte])));
    expect(lines).toEqual([
      { stream: 'stdout', content: '🌲', timestamp: new Date('2026-12-11T16:22:33.987Z') },
      { stream: 'stderr', content: 'Début 界', timestamp: expect.any(Date), incomplete: true },
    ]);
  });

  it('keeps incomplete lines for display and marks them unsafe for log checks', () => {
    const text = 'java.lang.OutOfMemoryError: Java heap space';
    const [first, second, third] = decode([
      frame(1, text + '\n' + stamp + text + '\n' + stamp + text),
    ]);
    expect(first?.incomplete).toBe(true);
    expect(second?.incomplete).toBeUndefined();
    expect(third?.incomplete).toBe(true);
  });

  it('preserves plain dates, numbers, blank lines, CRLF and multibyte TTY tails at every split', () => {
    const data = Buffer.from('123 players\r\n\nMay 5\n2026-12-01 letters\n🌍');
    for (let cut = 0; cut <= data.length; cut++) {
      const lines = decode([data.subarray(0, cut), data.subarray(cut)], true);
      expect(lines.map((line) => line.content)).toEqual([
        '123 players',
        '',
        'May 5',
        '2026-12-01 letters',
        '🌍',
      ]);
    }
  });

  it('wraps completed and ongoing lines without splitting surrogate pairs or dropping bytes', () => {
    const limit = LIMITS.maxConsoleLineLength;
    const payload = 'x'.repeat(limit - 1) + '🐈' + stamp + 'y'.repeat(32_768);
    for (const raw of [false, true]) {
      const text = stamp + payload + '\r\n';
      const bytes = raw ? Buffer.from(text) : frame(1, text);
      for (const split of [0, limit, limit + stamp.length + 1, bytes.length - 1]) {
        const lines = decode([bytes.subarray(0, split), bytes.subarray(split)], raw);
        expect(lines.map((line) => line.content).join('')).toEqual(payload);
        expect(lines[0]?.content).toBe('x'.repeat(limit - 1));
        for (const line of lines) {
          expect(line.wrapped).toBe(true);
          expect(line.content.length).toBeLessThanOrEqual(limit);
          expect(Buffer.from(line.content).toString('utf8')).toBe(line.content);
          expect(line.timestamp.toISOString()).toBe('2026-12-11T16:22:33.987Z');
        }
      }
    }
  });

  it('marks only parts of the long line when a continuation resembles a game event', () => {
    const content = 'x'.repeat(LIMITS.maxConsoleLineLength) + 'Server ready\nServer ready\n';
    const [first, second, third] = decode([frame(1, content)]);
    expect(first?.wrapped).toBe(true);
    expect(second).toMatchObject({ content: 'Server ready', wrapped: true });
    expect(third?.wrapped).toBeUndefined();
  });

  it('keeps an exact-limit line intact when CR and LF land in different reads', () => {
    const text = 'x'.repeat(LIMITS.maxConsoleLineLength);
    expect(
      decode([Buffer.from(text + '\r'), Buffer.from('\n')], true).map((line) => line.content),
    ).toEqual([text]);
  });

  it('yields complete lines without buffering a declared 4 GiB frame and catches early EOF', () => {
    const decoder = new LogDecoder(false);
    expect([...decoder.push(frame(1, 'first\n', 0xffffffff))][0]?.content).toBe('first');
    expect([...decoder.push(Buffer.from('second\ntail'))][0]?.content).toBe('second');
    expect(() => [...decoder.flush()]).toThrow(/partway/);
    expect(() => decode([Buffer.alloc(7)])).toThrow(/partway/);
    expect(() => decode([frame(3, 'daemon error')])).toThrow(/unexpected/);
  });

  it('collects command output without parsing timestamps or inserting line wraps', async () => {
    const data = Buffer.concat([
      frame(1, '2000 /data\r\n'),
      frame(2, 'a warning\n'),
      frame(1, stamp + 'z'.repeat(4096)),
      frame(1, '\n'),
    ]);
    await expect(
      collectExecOutput(Readable.from([data.subarray(0, 9), data.subarray(9)])),
    ).resolves.toEqual({
      stdout: '2000 /data\n' + stamp + 'z'.repeat(4096),
      stderr: 'a warning',
    });
  });

  it('rejects partial and excessive command output instead of reporting success', async () => {
    await expect(collectExecOutput(Readable.from([frame(1, '200', 8)]))).rejects.toThrow(/partway/);
    await expect(
      collectExecOutput(Readable.from([frame(1, Buffer.alloc(1024 * 1024))])),
    ).rejects.toThrow(/too much/);
  });
});
