import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';
import { useConsole } from '../use-console';

const connections: Wire[] = [];
class Wire extends EventTarget {
  static OPEN = 1;
  readyState = Wire.OPEN;
  send = vi.fn();
  close = vi.fn();

  constructor() {
    super();
    connections.push(this);
  }

  frame(payload: object) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

function mount() {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Wire);
  api.setAccessToken('fixture');
  const client = createQueryClient();
  return renderHook((id) => useConsole(id), {
    initialProps: 'first',
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

afterEach(() => {
  connections.length = 0;
  api.setAccessToken(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const line = (seq: number) => ({
  seq,
  stream: 'stdout',
  content: 'line ' + seq,
  timestamp: '2026-09-01T12:00:00Z',
});

it('ignores late open, ready, messages and close events from a previous server', () => {
  const { result, rerender } = mount();
  const old = connections[0]!;
  rerender('second');
  const current = connections[1]!;
  expect(old.close).toHaveBeenCalled();
  act(() => {
    current.dispatchEvent(new Event('open'));
    current.frame({ type: 'ready', serverId: 'second', status: 'offline', canWrite: false });
    current.frame({ type: 'logs', streamId: 'second', lines: [line(8)] });
    old.dispatchEvent(new Event('open'));
    old.frame({ type: 'ready', serverId: 'first', status: 'running', canWrite: true });
    old.frame({ type: 'logs', streamId: 'first', lines: [line(1)] });
    old.frame({ type: 'log', line: line(2) });
    old.frame({ type: 'error', code: 'forbidden', message: 'old error' });
    old.dispatchEvent(new CloseEvent('close', { code: 1000 }));
    vi.advanceTimersByTime(500);
  });
  expect(result.current.lines).toEqual([line(8)]);
  expect(result.current.connectionState).toBe('open');
  expect(result.current.canWrite).toBe(false);
  expect(result.current.serverStatus).toBe('offline');
  expect(result.current.notice).toBeNull();
  expect(result.current.historyGap).toBe(false);
});

it('keeps cleared output hidden on automatic replay while accepting new lines and warning about gaps', () => {
  const { result } = mount();
  const initial = connections[0]!;
  act(() => {
    initial.frame({ type: 'logs', streamId: 'first', lines: [line(1)] });
    initial.frame({ type: 'log', line: line(2) });
    initial.frame({ type: 'log', line: line(3) });
    result.current.clear();
    initial.dispatchEvent(new CloseEvent('close', { code: 1006 }));
    vi.advanceTimersByTime(600);
  });
  const fresh = connections[1]!;
  act(() => {
    fresh.frame({ type: 'logs', streamId: 'first', lines: [line(1)] });
    fresh.frame({ type: 'logs', streamId: 'first', lines: [1, 2, 3, 4].map(line) });
    fresh.frame({ type: 'logs', streamId: 'first', lines: [1, 2, 3, 4, 5].map(line) });
  });
  expect(result.current.lines).toEqual([line(4), line(5)]);
  expect(result.current.received).toBe(2);
  expect(result.current.historyGap).toBe(false);
  act(() => fresh.frame({ type: 'logs', streamId: 'first', lines: [line(77)] }));
  expect(result.current.historyGap).toBe(true);
  act(() => {
    result.current.clear();
    fresh.frame({ type: 'logs', streamId: 'rotated', lines: [line(1)] });
  });
  expect(result.current.lines).toEqual([line(1)]);
  expect(result.current.historyGap).toBe(true);
});
