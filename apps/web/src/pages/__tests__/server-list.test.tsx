import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useSearchParams } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';
import { ServersPage } from '../ServersPage';

vi.mock('@/components/servers/blueprint-picker', () => ({ useBlueprintIndex: () => new Map() }));
vi.mock('@/components/servers/server-card', () => ({
  serverGrid: 'grid',
  ServerCardSkeleton: () => null,
  ServerCard: ({ server }: { server: { id: string } }) => <button>Start {server.id}</button>,
}));
vi.mock('@/components/servers/pack-checks', () => ({
  PackChecks: () => <button>Check packs</button>,
}));

const result = (page: number, total: number, id?: string) => ({
  meta: { page, total, perPage: 24, totalPages: Math.ceil(total / 24) },
  data: id ? [{ id, blueprintKey: 'paper' }] : [],
});

function Location() {
  const [params, navigate] = useSearchParams();
  return (
    <>
      <span data-testid="location">{params.toString()}</span>
      <button onClick={() => navigate('q=dawn')}>Open saved view</button>
    </>
  );
}

function show(url: string) {
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Location />
        <ServersPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('hides the previous page, including power controls, during a delayed page request', async () => {
  let done!: (value: ReturnType<typeof result>) => void;
  const second = new Promise<ReturnType<typeof result>>((resolve) => {
    done = resolve;
  });
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce(result(1, 25, 'one'))
    .mockReturnValueOnce(second);
  show('/servers');
  await screen.findByText('Start one');
  fireEvent.click(screen.getByRole('button', { name: /next/i }));
  await screen.findByText('Loading your servers');
  expect(screen.queryByText('Start one')).toBeNull();
  expect(screen.queryByText('Check packs')).toBeNull();
  expect(screen.queryByText('No servers yet')).toBeNull();
  expect(get).toHaveBeenLastCalledWith('/servers', {
    query: expect.objectContaining({ page: 2 }),
    signal: expect.any(AbortSignal),
  });
  done(result(2, 25, 'two'));
  await screen.findByText('Start two');
  expect(screen.getByText(/page 2 of 2/)).toBeVisible();
});

it('returns to the last real page when the only server on page two disappears', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce(result(2, 25, 'gone'))
    .mockResolvedValueOnce(result(2, 24))
    .mockResolvedValueOnce(result(1, 24, 'remaining'));
  const client = show('/servers?page=2&status=offline&q=friends');
  await screen.findByText('Start gone');
  await act(() => client.invalidateQueries());
  await screen.findByText('Start remaining');
  expect(screen.queryByText('No matching servers')).toBeNull();
  expect(screen.getByTestId('location')).toHaveTextContent(/^status=offline&q=friends$/);
  expect(get).toHaveBeenLastCalledWith('/servers', {
    query: expect.objectContaining({ page: 1, search: 'friends', status: 'offline' }),
    signal: expect.any(AbortSignal),
  });
});

it('repairs an out-of-date link without losing its filters and ignores malformed parameters', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce(result(999, 53))
    .mockResolvedValueOnce(result(3, 53, 'last'));
  show('/servers?page=999&q=valley&sort=unknown&status=madeup');
  await screen.findByText('Start last');
  expect(get).toHaveBeenLastCalledWith('/servers', {
    query: { page: 3, perPage: 24, search: 'valley', sort: 'name', order: 'asc' },
    signal: expect.any(AbortSignal),
  });
  expect(screen.getByTestId('location')).toHaveTextContent(/page=3/);
  expect(screen.queryByText('No servers yet')).toBeNull();
});

it('cancels a pending draft when clearing filters and keeps the URL empty', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce(result(1, 0))
    .mockResolvedValue(result(1, 1, 'all'));
  show('/servers?q=valley&status=offline');
  await screen.findByText('No matching servers');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'cove' } });
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await screen.findByText('Start all');
  expect(search).toHaveFocus();
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 350)));
  expect(search).toHaveValue('');
  expect(screen.getByTestId('location')).toBeEmptyDOMElement();
  expect(get).toHaveBeenCalledTimes(2);
});

it('uses a saved filter when navigation interrupts typing and aborts the obsolete fetch', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValue(result(1, 1, 'visible'));
  show('/servers?q=lake');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'islands' } });
  fireEvent.click(screen.getByText('Open saved view'));
  await screen.findByText('Start visible');
  expect(search).toHaveValue('dawn');
  expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(screen.getByTestId('location')).toHaveTextContent(/^q=dawn$/);
});

it('submits one paused search, drops the old page and keeps the input ready for typing', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce(result(2, 25, 'old'))
    .mockResolvedValue(result(1, 0));
  show('/servers?page=2');
  await screen.findByText('Start old');
  const search = screen.getByRole('searchbox');
  search.focus();
  fireEvent.change(search, { target: { value: 'f' } });
  fireEvent.change(search, { target: { value: 'forest' } });
  expect(screen.queryByText('Start old')).toBeNull();
  expect(get).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^q=forest$/));
  await screen.findByText('No matching servers');
  expect(get).toHaveBeenCalledTimes(2);
  expect(search).toHaveValue('forest');
  expect(search).toHaveFocus();
});
