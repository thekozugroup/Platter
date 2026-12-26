import { getEventListeners } from 'node:events';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filterLogs } from '../log-filter.js';

const entries = [{ content: 'Ready' }, { content: 'warn' }, { content: 'WARN' }];
const search = (signal = new AbortController().signal) =>
  filterLogs(entries, '^warn$', false, signal);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('MCP log filter workers', () => {
  it('preserves JS syntax, the case flag and window order', async () => {
    expect(await search()).toEqual({ indices: [1, 2], scanned: 3, gaveUp: false });
    expect(await filterLogs(entries, '(?<=w)arn$', true, new AbortController().signal)).toEqual({
      indices: [1],
      scanned: 3,
      gaveUp: false,
    });
  });

  it('still rejects invalid expressions on an empty window', async () => {
    await expect(filterLogs([], '[', false, new AbortController().signal)).rejects.toMatchObject({
      code: 'bad_request',
      message: expect.stringContaining('not a valid regular expression'),
    });
  });

  it('bounds the payload and accepts a full truncated window including ellipses', async () => {
    const signal = new AbortController().signal;
    const window = Array.from({ length: 500 }, () => ({ content: '界'.repeat(2000) + '…' }));
    expect(await filterLogs(window, '…$', false, signal)).toMatchObject({
      scanned: 500,
      gaveUp: false,
    });
    await expect(filterLogs([...window, ...entries], 'x', false, signal)).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(
      filterLogs([{ content: 'x'.repeat(2002) }], 'x', false, signal),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(filterLogs(entries, 'x'.repeat(201), false, signal)).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('terminates an unresponsive worker at 250 ms even before one line completes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Withhold the go-ahead after startup, without executing a slow expression.
    const ready = new Promise<void>((resolve) => {
      vi.spyOn(Worker.prototype, 'postMessage').mockImplementationOnce(() => resolve());
    });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const signal = new AbortController().signal;
    const result = search(signal);
    await ready;
    vi.advanceTimersByTime(249);
    expect(terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(await result).toEqual({ indices: [], scanned: 0, gaveUp: true });
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never queues a third window and reclaims the two slots on cancellation', async () => {
    const controller = new AbortController();
    const stopping = vi.spyOn(Worker.prototype, 'terminate');
    const pending = [search(controller.signal), search(controller.signal)];
    await expect(search()).rejects.toMatchObject({ code: 'rate_limited', retryable: true });
    controller.abort();
    expect((await Promise.allSettled(pending)).map((item) => item.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(stopping).toHaveBeenCalledTimes(2);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    await expect(search(controller.signal)).rejects.toThrow(/cancelled/);
    expect(stopping).toHaveBeenCalledTimes(2);
    const next = await Promise.all([search(), search()]);
    expect(next.every((item) => item.scanned === 3)).toBe(true);
  });

  it('terminates and releases a worker when the client cancels during matching', async () => {
    const controller = new AbortController();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    vi.spyOn(Worker.prototype, 'postMessage').mockImplementationOnce(() => controller.abort());
    await expect(search(controller.signal)).rejects.toThrow(/cancelled/);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect((await search()).scanned).toBe(3);
  });

  it('keeps worker errors private and allows the next search', async () => {
    vi.spyOn(Worker.prototype, 'postMessage').mockImplementationOnce(function (this: Worker) {
      this.emit('error', new Error('private runtime details'));
    });
    await expect(search()).rejects.toMatchObject({
      code: 'service_unavailable',
      message: expect.not.stringContaining('private'),
    });
    expect((await search()).scanned).toBe(3);
  });

  it('bounds thread startup separately and clears the abort listener', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signal = new AbortController().signal;
    const result = search(signal);
    vi.advanceTimersByTime(5000);
    await expect(result).rejects.toMatchObject({ code: 'service_unavailable', retryable: true });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
