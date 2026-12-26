import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api-client.js';
import { useNodeCapacity } from '../use-nodes.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it('stops a node scan after the final observer leaves, including when changing nodes', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  const scans = new Map<string, AbortSignal>();
  const get = vi.spyOn(api, 'get').mockImplementation(async (path, options) => {
    const signal = options?.signal;
    if (!signal) throw new Error('Missing capacity signal');
    scans.set(path, signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const first = renderHook((id: string) => useNodeCapacity(id), { wrapper, initialProps: 'nod_a' });
  const second = renderHook(() => useNodeCapacity('nod_a'), { wrapper });
  expect(get).toHaveBeenCalledTimes(1);
  const original = scans.get('/nodes/nod_a/capacity');
  expect(original?.aborted).toBe(false);
  first.rerender('nod_b');
  expect(get).toHaveBeenCalledTimes(2);
  expect(original?.aborted).toBe(false);
  second.unmount();
  expect(original?.aborted).toBe(true);
  const next = scans.get('/nodes/nod_b/capacity');
  expect(next?.aborted).toBe(false);
  first.unmount();
  expect(next?.aborted).toBe(true);
  client.clear();
});
