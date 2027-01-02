import { render, screen, waitFor, act } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModpackPreview, ModpackVersion } from '@platter/shared';
import { PackPicker, type PackChoice } from '@/components/mods/pack-picker';
import { packTarget } from '@/components/mods/pack-version';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';

const version: ModpackVersion = {
  id: 'Trail100',
  name: 'Alpine 1',
  versionNumber: '1',
  versionType: 'release',
  datePublished: '2026-04-01T00:00:00Z',
  gameVersions: ['1.21.1'],
  loaders: ['fabric'],
  size: 1048576,
};
const other: ModpackVersion = { ...version, id: 'Trail110', name: 'Alpine 2', versionNumber: '2' };
const request = {
  versionId: version.id,
  gameVersion: '1.21.1',
  loader: 'fabric',
  size: version.size,
} as const;
const report: ModpackPreview = {
  projectId: 'Alpine01',
  ...request,
  loaderVersion: '0.16.3',
  required: { count: 64, bytes: 67108864 },
  optional: { count: 3, bytes: 3145728 },
  clientOnly: 8,
  requiredMods: {
    count: 40,
    paths: Array.from({ length: 30 }, (_, i) => 'mods/Peak' + i + '.jar'),
  },
  overrides: { count: 2, bytes: 1024 },
};
const button = (name: string) => screen.getByRole('button', { name });
const start = () => button('Preview pack files');
const choice = (first: ModpackVersion): PackChoice => ({
  detail: {
    project: {
      id: report.projectId,
      title: 'Alpine',
      slug: 'alpine',
      description: 'Climb peaks',
      downloads: 2,
      iconUrl: null,
      url: 'https://modrinth.com/modpack/alpine',
      serverSide: 'required',
    },
    versions: [first, other],
    current: null,
    update: null,
  },
  target: packTarget(first),
});
function setup(first = version) {
  const user = userEvent.setup(),
    client = createQueryClient();
  const post = vi.spyOn(api, 'post').mockResolvedValue(report);
  const submit = vi.fn();
  function Picker() {
    const [pack, setPack] = useState<PackChoice | null>(() => choice(first));
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(pack?.target.version?.id);
        }}
      >
        <PackPicker choice={pack} onChange={setPack} />
        <button type="submit">Review</button>
      </form>
    );
  }
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Picker />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { user, submit, post, unmount: view.unmount };
}
afterEach(() => vi.restoreAllMocks());

it('only downloads the selected archive on request and separates indexed counts from actual requirements', async () => {
  const { user, post, submit } = setup();
  expect(post).not.toHaveBeenCalled();
  expect(start()).toHaveAccessibleDescription(/Optional 1.0 MB archive download/i);
  await user.click(start());
  expect(await screen.findByText(/64 required files/)).toHaveTextContent(
    /3 optional.*8 client-only/,
  );
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith(
    '/modpacks/modrinth/Alpine01/preview',
    request,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(button('Hide preview')).toHaveFocus();
  expect(screen.getByText(/Fabric 0.16.3/)).toHaveTextContent(/2 bundled server overrides/);
  expect(screen.getByText(/Index totals/)).toHaveTextContent(/replaced.*disk or memory/);
  await user.click(screen.getByText('Required mod JARs (40)'));
  expect(screen.getByText(/first 30 of 40/)).toBeVisible();
  expect(screen.getByRole('list', { name: 'Required mod JARs (40)' }).children).toHaveLength(30);
  await user.click(button('Hide preview'));
  expect(start()).toHaveFocus();
  expect(screen.queryByText(/64 required files/)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it('shows empty categories and distinguishes unavailable details from zero bundled files', async () => {
  const { user, post } = setup();
  post.mockResolvedValueOnce({
    ...report,
    overrides: null,
    loaderVersion: null,
    requiredMods: { count: 0, paths: [] },
    optional: { count: 0, bytes: 0 },
  });
  await user.click(start());
  expect(await screen.findByText(/No required JARs/)).toBeVisible();
  expect(screen.getByText(/Fabric version unavailable/)).toHaveTextContent(/overrides unavailable/);
  expect(screen.getByText(/64 required files/)).toHaveTextContent(/0 optional/);
});

it('cancels, ignores late responses and keeps review available during a transfer', async () => {
  const { user, post, submit, unmount } = setup();
  let done!: (data: ModpackPreview) => void;
  post
    .mockReturnValueOnce(
      new Promise((resolve) => {
        done = resolve;
      }),
    )
    .mockReturnValue(new Promise(() => {}));
  await user.click(start());
  await user.click(button('Cancel preview'));
  expect(start()).toHaveFocus();
  expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  await user.click(start());
  await act(async () => done(report));
  expect(button('Cancel preview')).toBeVisible();
  expect(screen.queryByText(/64 required/)).toBeNull();
  await user.click(button('Review'));
  expect(submit).toHaveBeenCalledWith(version.id);
  unmount();
  expect(post.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
});

it('drops paths and aborts requests on version changes without automatically downloading replacements', async () => {
  const { user, post } = setup();
  await user.click(start());
  await screen.findByText(/64 required files/);
  const select = screen.getByRole('combobox', { name: 'Pack version' });
  await user.selectOptions(select, other.id);
  expect(screen.queryByText(/64 required files/)).toBeNull();
  expect(post).toHaveBeenCalledOnce();
  post.mockReturnValueOnce(new Promise(() => {}));
  await user.click(start());
  await user.selectOptions(select, version.id);
  expect(post.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
  expect(start()).toBeEnabled();
  expect(post).toHaveBeenCalledTimes(2);
});

it('rejects mismatched releases and malformed paths, and reports safe retry and stale messages without blocking review', async () => {
  const { user, post, submit } = setup();
  post
    .mockResolvedValueOnce({ ...report, loader: 'quilt' })
    .mockResolvedValueOnce({ ...report, requiredMods: { count: 1, paths: ['mods/../SECRET.jar'] } })
    .mockRejectedValueOnce(new ApiError({ status: 429, code: 'rate_limited', message: 'SECRET' }))
    .mockRejectedValueOnce(new ApiError({ status: 409, code: 'conflict', message: 'SECRET' }));
  await user.click(start());
  expect(await screen.findByRole('alert')).toHaveTextContent(/Could not read/);
  for (const text of [/Could not read/, /Wait a minute/, /Change pack/]) {
    await user.click(button('Retry preview'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(text));
  }
  expect(screen.queryByText(/SECRET|64 required/)).toBeNull();
  await user.click(button('Review'));
  expect(submit).toHaveBeenCalledWith(version.id);
  await user.click(button('Dismiss preview error'));
  expect(start()).toHaveFocus();
  expect(post).toHaveBeenCalledTimes(4);
});

it.each([
  [{ packCheck: ['index'] }, /pack index/],
  [
    { packCheck: ['index'], incompatibleArchive: ['single'] },
    /NeoForge build targets a different Minecraft version/,
  ],
])(
  'uses known pack verification hints instead of exposing private error details',
  async (details, message) => {
    const { user, post } = setup();
    post.mockRejectedValueOnce(
      new ApiError({
        status: 503,
        code: 'service_unavailable',
        details,
        message: 'SECRET',
      }),
    );
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText(/SECRET/)).toBeNull();
    expect(button('Dismiss preview error')).toHaveFocus();
  },
);

it.each([{ size: 268435457 }, { fileChecksAvailable: false }])(
  'does not offer an unsupported preview %#',
  async (patch) => {
    const { user, post, submit } = setup({ ...version, ...patch });
    expect(screen.queryByText('Preview pack files')).toBeNull();
    expect(screen.getByText(/256 MiB|checksum/)).toBeVisible();
    await user.click(button('Review'));
    expect(submit).toHaveBeenCalledWith(version.id);
    expect(post).not.toHaveBeenCalled();
  },
);

it('aborts pending work when changing pack and safely returns to search', async () => {
  const { user, post, submit } = setup();
  vi.spyOn(api, 'get').mockResolvedValue({ hits: [], total: 0, offset: 0, limit: 6 });
  post.mockReturnValueOnce(new Promise(() => {}));
  await user.click(start());
  await user.click(button('Change pack'));
  await waitFor(() => expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true));
  expect(screen.getByLabelText('Search Modrinth packs')).toHaveFocus();
  expect(screen.queryByText('Preview pack files')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});
