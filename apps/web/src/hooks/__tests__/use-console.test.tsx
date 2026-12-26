import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { LogLine } from '@platter/shared';
import type { ConsoleSocketHandlers } from '@/lib/console-socket.js';
import { createQueryClient } from '@/lib/query.js';
import { useConsole } from '../use-console';

let socket: ConsoleSocketHandlers;
vi.mock('@/lib/console-socket.js', () => ({
  ConsoleSocket: class {
    constructor(_id: string, handlers: ConsoleSocketHandlers) {
      socket = handlers;
    }
    connect() {}
    close() {}
  },
}));

const line = (seq: number, content = 'same message'): LogLine => ({
  seq,
  stream: 'stdout',
  content,
  timestamp: '2026-09-01T12:00:00Z',
});

function setup() {
  vi.useFakeTimers();
  const client = createQueryClient();
  return renderHook(() => useConsole('srv_test'), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  }).result;
}

afterEach(() => {
  vi.useRealTimers();
});

it('preserves repeated messages within one millisecond without doubling replayed output', () => {
  const result = setup();
  act(() => socket.onBacklog?.([line(1), line(2)]));
  expect(result.current.lines).toHaveLength(2);
  act(() => {
    socket.onLog?.(line(3, 'current'));
    socket.onLog?.(line(4, 'pending'));
    socket.onBacklog?.([line(1), line(2), line(3, 'current'), line(4, 'pending')]);
  });
  expect(result.current.lines.map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
  expect(result.current.historyGap).toBe(false);
  act(() => socket.onBacklog?.([line(1, 'different process')]));
  expect(result.current.lines.at(-1)?.content).toBe('different process');
});

it('reports a forward gap, clears queued output and resumes at the next live line', () => {
  const result = setup();
  act(() => {
    socket.onBacklog?.([line(1)]);
    socket.onBacklog?.([line(85, 'recent')]);
    socket.onLog?.(line(86, 'live'));
    socket.onLog?.(line(87, 'pending'));
  });
  expect(result.current.historyGap).toBe(true);
  act(() => {
    result.current.clear();
    vi.advanceTimersByTime(500);
  });
  expect(result.current.lines).toEqual([]);
  expect(result.current.historyGap).toBe(false);
  act(() => {
    socket.onLog?.(line(88));
    vi.advanceTimersByTime(500);
  });
  expect(result.current.lines.map(({ seq }) => seq)).toEqual([88]);
});

it('retains the most recent 2000 lines after a burst longer than the timer window', () => {
  const result = setup();
  act(() => {
    for (let i = 1; i <= 9600; i++) socket.onLog?.(line(i));
    vi.advanceTimersByTime(500);
  });
  expect(result.current.lines).toHaveLength(2000);
  expect(result.current.lines[0]?.seq).toBe(7601);
  expect(result.current.lines.at(-1)?.seq).toBe(9600);
});
