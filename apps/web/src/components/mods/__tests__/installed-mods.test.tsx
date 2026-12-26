import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { InstalledMods } from '@/components/mods/installed-mods';
import { createQueryClient } from '@/lib/query.js';

const mods = ['Lanterns', 'Waypoints'].map((title) => ({
  title,
  projectId: title,
  source: 'modrinth',
  target: 'plugins',
  filename: title + '.jar',
  versionNumber: '1.0',
  sizeBytes: 1024,
  installedAt: '2026-01-01T00:00:00Z',
  installedByName: null,
}));
const update = { installed: mods[0], latest: { versionNumber: '2.0' }, prerelease: false };
const done = { checked: 2, unavailable: 0, total: 2, revision: 'one', nextCursor: null };
const first = { ...done, checked: 1, nextCursor: 'continue' };
const failure = (status: number) =>
  Response.json(
    {
      error: {
        code: status === 409 ? 'conflict' : 'service_unavailable',
        message: 'Could not check mods.',
      },
    },
    { status },
  );

async function show(...pages: Array<Response | Promise<Response>>) {
  const checks: Array<string | null> = [];
  let lists = 0;
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input, 'https://example.test');
    if (url.pathname.endsWith('/mods/installed')) {
      lists++;
      return Response.json({ data: mods, sources: ['modrinth'], revision: 'one' });
    }
    checks.push(url.searchParams.get('cursor'));
    return pages.shift() ?? failure(503);
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <InstalledMods onOpenMod={() => undefined} serverId="srv_1" />
    </QueryClientProvider>,
  );
  await screen.findByText('Lanterns');
  expect(checks).toEqual([]);
  fireEvent.click(screen.getByText('Check for updates'));
  return { checks, lists: () => lists };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('requires a list refresh if the first page is already for a different installation', async () => {
  await show(Response.json({ data: [], coverage: { ...done, revision: 'changed' } }));
  await screen.findByText('Refresh installed mods');
  expect(screen.queryByText(/No updates found/)).toBeNull();
});

it('checks one page per click and retains updates across a retry', async () => {
  const { checks } = await show(
    Response.json({ data: [update], coverage: first }),
    failure(503),
    Response.json({ data: [], coverage: { ...done, checked: 1 } }),
  );
  await screen.findByText(/Version 2.0 is available/);
  expect(screen.getByText(/Checked 1 of 2/)).toBeVisible();
  expect(checks).toEqual([null]);
  fireEvent.click(screen.getByText('Continue checking'));
  await screen.findByText(/Could not check mods/);
  expect(checks).toEqual([null, 'continue']);
  expect(screen.queryByText(/No updates found/)).toBeNull();
  fireEvent.click(screen.getByText('Retry this batch'));
  await screen.findByText(/Checked 2 of 2/);
  expect(screen.getByText(/Version 2.0 is available/)).toBeVisible();
  expect(screen.queryByText(/No updates found/)).toBeNull();
  expect(checks).toEqual([null, 'continue', 'continue']);
});

it('starts a rerun at page one and clears obsolete version badges', async () => {
  const { checks } = await show(
    Response.json({ data: [update], coverage: first }),
    Response.json({ data: [], coverage: { ...done, checked: 1 } }),
    Response.json({ data: [], coverage: done }),
  );
  fireEvent.click(await screen.findByText('Continue checking'));
  await screen.findByText(/Checked 2 of 2/);
  expect(screen.getByText(/Version 2.0 is available/)).toBeVisible();
  fireEvent.click(screen.getByText('Check for updates'));
  await screen.findByText(/No updates found/);
  expect(screen.queryByText(/Version 2.0 is available/)).toBeNull();
  expect(checks).toEqual([null, 'continue', null]);
});

it('never reports an all-clear after an error or an unavailable registry lookup', async () => {
  const { checks } = await show(
    failure(503),
    Response.json({ data: [], coverage: { ...done, checked: 1, unavailable: 1 } }),
  );
  await screen.findByText(/Could not check mods/);
  expect(screen.queryByText(/No updates found/)).toBeNull();
  fireEvent.click(screen.getByText('Check for updates'));
  await screen.findByText(/Could not verify 1/);
  expect(screen.queryByText(/No updates found/)).toBeNull();
  expect(checks).toEqual([null, null]);
});

it('discards stale results and refreshes the list without polling the registry', async () => {
  const { checks, lists } = await show(
    Response.json({ data: [update], coverage: first }),
    failure(409),
    Response.json({ data: [], coverage: done }),
  );
  fireEvent.click(await screen.findByText('Continue checking'));
  const refresh = await screen.findByText('Refresh installed mods');
  expect(screen.queryByText(/Version 2.0 is available/)).toBeNull();
  fireEvent.click(refresh);
  await waitFor(() => expect(lists()).toBe(2));
  expect(checks).toEqual([null, 'continue']);
  fireEvent.click(await screen.findByText('Check for updates'));
  await screen.findByText(/No updates found/);
  expect(checks).toEqual([null, 'continue', null]);
});

it('holds focus and shows progress without scheduling duplicate work during a slow check', async () => {
  let finish!: (value: Response) => void;
  const waiting = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { checks } = await show(Response.json({ data: [], coverage: first }), waiting);
  const button = await screen.findByText('Continue checking');
  button.focus();
  fireEvent.click(button);
  await screen.findByText(/Checked 1 of 2. Checking the next batch/);
  expect(button).toHaveFocus();
  expect(button).toHaveAttribute('aria-busy', 'true');
  fireEvent.click(button);
  finish(Response.json({ data: [], coverage: { ...done, checked: 1 } }));
  await screen.findByText(/No updates found/);
  expect(checks).toEqual([null, 'continue']);
});
