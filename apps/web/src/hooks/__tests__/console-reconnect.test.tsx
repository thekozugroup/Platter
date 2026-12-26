import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WS_CLOSE } from '@platter/shared';
import { api } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';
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
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const line = (seq: number) => ({
  seq,
  stream: 'stdout',
  content: 'line ' + seq,
  timestamp: '2026-09-01T12:00:00Z',
});

it.each([WS_CLOSE.gone, WS_CLOSE.accessChanged])(
  'forgets queued and visible logs on access change %s',
  (code) => {
    const { result } = mount();
    const current = connections[0]!;
    act(() => {
      current.frame({ type: 'ready', serverId: 'first', status: 'running', canWrite: true });
      current.frame({ type: 'logs', streamId: 'first', lines: [line(1)] });
    });
    expect(result.current.lines).toEqual([line(1)]);
    act(() => {
      current.frame({ type: 'log', line: line(2) });
      current.dispatchEvent(new CloseEvent('close', { code }));
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.lines).toEqual([]);
    expect(result.current.received).toBe(0);
    expect(result.current.canWrite).toBe(false);
    expect(connections).toHaveLength(code === WS_CLOSE.gone ? 1 : 2);
  },
);
it('can refresh in every new token lifetime but never spins after a failed retry', async () => {
  const { result } = mount();
  const refresh = vi.spyOn(api, 'ensureFreshToken').mockResolvedValue('new token');
  for (let index = 0; index < 2; index++) {
    const wire = connections[index]!;
    await act(async () => {
      wire.frame({ type: 'ready', serverId: 'first', status: 'running', canWrite: true });
      wire.dispatchEvent(new CloseEvent('close', { code: WS_CLOSE.unauthorized }));
      await Promise.resolve();
    });
    expect(connections).toHaveLength(index + 2);
  }
  act(() =>
    connections[2]!.dispatchEvent(new CloseEvent('close', { code: WS_CLOSE.unauthorized })),
  );
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(result.current.connectionState).toBe('closed');
  expect(connections).toHaveLength(3);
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

it('waits for console access and forgets its readings on disconnect or revocation', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Wire);
  api.setAccessToken('fixture');
  const client = createQueryClient();
  const { rerender, result } = renderHook((enabled) => useConsole('srv_first', enabled), {
    initialProps: false,
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  expect(connections).toHaveLength(0);
  rerender(true);
  const first = connections[0]!;
  const stats = {
    serverId: 'srv_first',
    status: 'running',
    cpuPercent: 17,
    memoryBytes: 100,
    memoryLimitBytes: 300,
    diskBytes: 30,
    networkRxBytes: 0,
    networkTxBytes: 0,
    uptimeSeconds: 10,
    playersOnline: null,
    playersMax: null,
    sampledAt: new Date().toISOString(),
  };
  act(() => {
    first.frame({ type: 'ready', serverId: 'srv_first', status: 'running', canWrite: true });
    first.frame({ type: 'stats', stats: { ...stats, serverId: 'srv_other' } });
  });
  expect(result.current.stats).toBeNull();
  act(() => first.frame({ type: 'stats', stats }));
  expect(result.current.stats?.cpuPercent).toBe(17);
  act(() => first.dispatchEvent(new CloseEvent('close', { code: 1006 })));
  expect(result.current.stats).toBeNull();
  expect(result.current.connectionState).toBe('reconnecting');
  rerender(false);
  act(() => {
    vi.advanceTimersByTime(60000);
  });
  expect(connections).toHaveLength(1);
  rerender(true);
  const next = connections[1]!;
  act(() => {
    next.frame({ type: 'ready', serverId: 'srv_first', status: 'running', canWrite: true });
    next.frame({ type: 'stats', stats });
    next.frame({ type: 'logs', lines: [line(1)] });
  });
  expect(result.current.lines).toHaveLength(1);
  rerender(false);
  expect(next.close).toHaveBeenCalledOnce();
  expect(result.current.stats).toBeNull();
  expect(result.current.lines).toEqual([]);
  expect(result.current.canWrite).toBe(false);
  expect(result.current.connectionState).toBe('closed');
});

it('closes immediately on a session change and never authenticates a late socket', () => {
  const { result } = mount();
  const wire = connections[0]!;
  act(() => {
    api.setAccessToken(null);
    wire.dispatchEvent(new Event('open'));
    wire.dispatchEvent(new CloseEvent('close', { code: WS_CLOSE.unauthorized }));
    vi.advanceTimersByTime(30000);
  });
  expect(wire.close).toHaveBeenCalled();
  expect(wire.send).not.toHaveBeenCalled();
  expect(connections).toHaveLength(1);
  expect(result.current.connectionState).toBe('closed');
});

it('separates console access from stats, expires silent samples and clears the live cache on access changes', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Wire);
  api.setAccessToken('fixture');
  const client = createQueryClient();
  const { result, rerender } = renderHook((readStats) => useConsole('srv_first', true, readStats), {
    initialProps: false,
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const wire = connections[0]!;
  const key = queryKeys.servers.stats('srv_first');
  const stats = {
    serverId: 'srv_first',
    status: 'running',
    usageAvailable: false,
    cpuPercent: 42,
    memoryBytes: 900,
    memoryLimitBytes: 1024,
    diskBytes: 9,
    networkRxBytes: 13,
    networkTxBytes: 42,
    uptimeSeconds: 10,
    playersOnline: 4,
    playersMax: 10,
    sampledAt: new Date().toISOString(),
  };
  const emit = () => act(() => wire.frame({ type: 'stats', stats }));
  act(() => {
    wire.frame({ type: 'ready', serverId: 'srv_first', status: 'running', canWrite: true });
    wire.frame({ type: 'logs', lines: [line(1)] });
  });
  emit();
  expect(result.current.stats).toBeNull();
  expect(client.getQueryData(key)).toBeUndefined();
  rerender(true);
  emit();
  expect(result.current.stats).toEqual(stats);
  expect(client.getQueryData(key)).toEqual(stats);
  rerender(false);
  expect(result.current.stats).toBeNull();
  expect(client.getQueryData(key)).toBeUndefined();
  expect(result.current.lines).toEqual([line(1)]);
  expect(result.current.canWrite).toBe(true);
  expect(connections).toHaveLength(1);
  rerender(true);
  emit();
  act(() => {
    vi.advanceTimersByTime(20_001);
  });
  expect(result.current.stats).toBeNull();
  expect(client.getQueryData(key)).toBeUndefined();
  emit();
  act(() => api.setAccessToken(null));
  expect(result.current.stats).toBeNull();
  expect(client.getQueryData(key)).toBeUndefined();
  emit();
  expect(result.current.stats).toBeNull();
});
