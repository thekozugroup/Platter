import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModpackDetail, ModpackVersion, Server } from '@platter/shared';
import { PackPicker, type PackChoice } from '@/components/mods/pack-picker';
import { PackUpdates } from '@/components/mods/pack-updates';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';

const current: ModpackVersion = {
  id: 'old00001',
  name: 'Arcadia 1.2',
  versionNumber: '1.2',
  versionType: 'release',
  gameVersions: ['1.21.1'],
  loaders: ['fabric'],
  datePublished: '2026-01-01T00:00:00Z',
  size: 120000,
};
const update: ModpackVersion = {
  ...current,
  id: 'new00001',
  name: 'Arcadia 1.3',
  versionNumber: '1.3',
  datePublished: '2026-02-01T00:00:00Z',
};
const preview: ModpackVersion = {
  ...update,
  id: 'beta0001',
  name: 'Arcadia preview',
  versionNumber: '1.4b',
  versionType: 'beta',
  gameVersions: ['26.1.1'],
};
const detail: ModpackDetail = {
  project: {
    id: 'ArcadiaX',
    slug: 'arcadia',
    title: 'Arcadia',
    description: 'New biomes',
    downloads: 840,
    iconUrl: null,
    serverSide: 'required',
    url: 'https://modrinth.com/modpack/arcadia',
  },
  versions: [preview, update, current],
  current,
  update,
};
const server: Server = {
  description: '',
  blueprintKey: 'minecraft-java',
  nodeId: 'node_1',
  ownerId: 'usr_1',
  containerId: null,
  limits: { memoryMb: 4096, diskMb: 8192, cpuCores: 2, swapMb: 0, ioWeight: 500 },
  allocations: [],
  connectString: null,
  redactedVariables: [],
  autoStart: true,
  autoRestart: true,
  lastExitCode: null,
  lastCrashAt: null,
  installedAt: null,
  startedAt: null,
  createdAt: current.datePublished,
  updatedAt: current.datePublished,
  id: 'srv_1',
  name: 'Meadow',
  status: 'offline',
  permissions: ['server.update', 'files.write'],
  variables: {
    MODRINTH_MODPACK: 'ArcadiaX',
    MODRINTH_VERSION: current.id,
    VERSION: '1.21.1',
    MODRINTH_LOADER: 'fabric',
  },
};

function Picker() {
  const [choice, setChoice] = useState<PackChoice | null>(null);
  return <PackPicker choice={choice} onChange={setChoice} />;
}

function renderWithApi(ui: React.ReactNode, data: ModpackDetail = detail) {
  const client = createQueryClient();
  const get = vi.spyOn(api, 'get').mockImplementation(async (path) => {
    if (path.endsWith('/modpack')) return { modpack: null };
    if (path === '/modpacks/modrinth')
      return { hits: [data.project], total: 1, limit: 6, offset: 0 };
    return data;
  });
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    ...server,
    variables: { ...server.variables, MODRINTH_VERSION: update.id },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), client, get, post };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Modrinth pack selection', () => {
  it('prefers stable builds and displays runtime requirements on an opt-in prerelease', async () => {
    const { user } = renderWithApi(<Picker />);
    await user.click(await screen.findByRole('button', { name: 'Choose Arcadia' }));
    const versions = await screen.findByRole('combobox', { name: 'Pack version' });
    expect(versions).toHaveValue(update.id);
    await user.selectOptions(versions, preview.id);
    expect(screen.getByText(/beta build is a prerelease/)).toBeInTheDocument();
    expect(screen.getByText(/Java 25 required/)).toHaveTextContent('Minecraft 26.1.1');
    await user.click(screen.getByRole('button', { name: 'Change pack' }));
    expect(screen.getByRole('searchbox')).toHaveFocus();
  });

  it('never sends a pasted URL upstream and honors a specific version link', async () => {
    const { user, get } = renderWithApi(<Picker />);
    const input = screen.getByRole('searchbox', { name: 'Search Modrinth packs' });
    await user.click(input);
    await user.paste('https://modrinth.com.example.org/modpack/arcadia');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByRole('button', { name: 'Open pack link' })).toBeNull();
    await user.clear(input);
    await user.paste('https://www.modrinth.com/modpack/arcadia/version/old00001?utm_source=x');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('combobox', { name: 'Pack version' })).toHaveValue(current.id);
    expect(get).toHaveBeenCalledWith('/modpacks/modrinth/arcadia', {
      query: { requestedVersion: current.id },
    });
    expect(JSON.stringify(get.mock.calls)).not.toContain('https://');
  });

  it('accepts a project versions page without making it a requested build', async () => {
    const { user, get } = renderWithApi(<Picker />);
    await user.click(screen.getByRole('searchbox'));
    await user.paste('modrinth.com/modpack/arcadia/versions');
    await user.click(screen.getByRole('button', { name: 'Open pack link' }));
    expect(await screen.findByRole('combobox', { name: 'Pack version' })).toHaveValue(update.id);
    expect(get).toHaveBeenCalledWith('/modpacks/modrinth/arcadia', {
      query: { requestedVersion: undefined },
    });
  });

  it('keeps a failed version link editable and preserves the requested label on retry', async () => {
    const { user, get } = renderWithApi(<Picker />);
    const search = screen.getByRole('searchbox');
    await user.click(search);
    const link = 'https://modrinth.com/modpack/arcadia/version/1.2';
    await user.paste(link);
    get.mockRejectedValueOnce(
      new ApiError({
        code: 'service_unavailable',
        status: 503,
        message: 'Modrinth is unavailable.',
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Open pack link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open');
    expect(search).toHaveValue(link);
    await user.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(await screen.findByRole('combobox', { name: 'Pack version' })).toHaveValue(current.id);
    expect(get).toHaveBeenLastCalledWith('/modpacks/modrinth/arcadia', {
      query: { requestedVersion: '1.2' },
    });
  });

  it('does not substitute the newest release when a linked release has disappeared', async () => {
    const { user } = renderWithApi(<Picker />);
    await user.click(screen.getByRole('searchbox'));
    await user.paste('https://modrinth.com/modpack/arcadia/version/deleted');
    await user.click(screen.getByRole('button', { name: 'Open pack link' }));
    expect(await screen.findByRole('combobox', { name: 'Pack version' })).toHaveValue('');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not match');
  });
});

describe('Modrinth version review', () => {
  it('checks on demand and sends the reviewed pin only after explicit confirmation', async () => {
    const { user, get, post, client } = renderWithApi(<PackUpdates server={server} />);
    expect(get.mock.calls.some(([path]) => path.endsWith('/versions'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const review = await screen.findByRole('button', { name: 'Review update' });
    await user.click(review);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Arcadia · 1.2 → 1.3');
    expect(dialog).toHaveTextContent('Make a backup first');
    expect(post).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Pin version' }));
    expect(await screen.findByText(/Version pinned/)).toHaveTextContent(
      /Start the server to apply/,
    );
    expect(post).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/modpack/version', {
      projectId: 'ArcadiaX',
      versionId: update.id,
      gameVersion: '1.21.1',
      loader: 'fabric',
      expectedVersion: current.id,
    });
    expect(
      client.getQueryData<Server>(queryKeys.servers.detail(server.id))?.variables.MODRINTH_VERSION,
    ).toBe(update.id);
  });

  it('warns before a downgrade and closes with Escape without saving', async () => {
    const { user, post } = renderWithApi(
      <PackUpdates
        server={{ ...server, variables: { ...server.variables, MODRINTH_VERSION: update.id } }}
      />,
      { ...detail, current: update, update: null },
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const versions = await screen.findByRole('combobox', { name: 'Target version' });
    expect(versions).toHaveValue('');
    await user.selectOptions(versions, current.id);
    await user.click(screen.getByRole('button', { name: 'Review change' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('older build');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(post).not.toHaveBeenCalled();
  });

  it('explains a running server and blocks the write', async () => {
    const { user } = renderWithApi(<PackUpdates server={{ ...server, status: 'running' }} />);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const review = await screen.findByRole('button', { name: 'Review update' });
    expect(review).toBeDisabled();
    expect(review).toHaveAccessibleDescription(/Stop the server/);
  });

  it('does not offer a pin with only one of the required permissions', async () => {
    const { user } = renderWithApi(
      <PackUpdates server={{ ...server, permissions: ['files.write'] }} />,
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    expect(await screen.findByText(/requires permission/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
  });

  it.each([
    { MODRINTH_MODPACK: 'https://modrinth.com/modpack/arcadia/version/1.2', MODRINTH_VERSION: '' },
    { MODRINTH_MODPACK: 'arcadia', MODRINTH_VERSION: '1.2' },
  ])(
    'recognizes a legacy pin and excludes its canonical ID from target options',
    async (variables) => {
      const { user, post } = renderWithApi(<PackUpdates server={{ ...server, variables }} />);
      expect(screen.getByText(/Configured · 1.2/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
      const options = await screen.findByRole('combobox', { name: 'Target version' });
      expect(within(options).queryByRole('option', { name: /^1\.2 / })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Review update' }));
      await user.click(await screen.findByRole('button', { name: 'Pin version' }));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          '/servers/srv_1/modpack/version',
          expect.objectContaining({
            versionId: update.id,
            expectedVersion: variables.MODRINTH_VERSION || null,
          }),
        ),
      );
    },
  );

  it('does not call an unpinned legacy server up to date or select its target', async () => {
    const { user, post } = renderWithApi(
      <PackUpdates server={{ ...server, variables: { MODRINTH_MODPACK: 'arcadia' } }} />,
      { ...detail, current: null, update: null },
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const target = await screen.findByRole('combobox', { name: 'Target version' });
    expect(target).toHaveValue('');
    expect(screen.getByText(/no pinned version/)).toBeInTheDocument();
    await user.selectOptions(target, current.id);
    await user.click(screen.getByRole('button', { name: 'Review change' }));
    await user.click(await screen.findByRole('button', { name: 'Pin version' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/servers/srv_1/modpack/version',
        expect.objectContaining({ versionId: current.id, expectedVersion: null }),
      ),
    );
  });

  it('does not keep offering a stale update when the next check fails', async () => {
    const { user, get } = renderWithApi(<PackUpdates server={server} />);
    const check = screen.getByRole('button', { name: 'Check for pack updates' });
    await user.click(check);
    expect(await screen.findByRole('button', { name: 'Review update' })).toBeEnabled();
    get.mockRejectedValueOnce(
      new ApiError({
        code: 'service_unavailable',
        status: 503,
        message: 'Modrinth is unavailable.',
      }),
    );
    await user.click(check);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check pack versions');
    expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
    expect(screen.queryByText(/newer stable release/)).toBeNull();
  });

  it('requires a fresh review after a rejected write and never reports an install', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post.mockRejectedValueOnce(
      new ApiError({ code: 'conflict', status: 409, message: 'The pin changed.' }),
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Review update' }));
    await user.click(await screen.findByRole('button', { name: 'Pin version' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The pin changed.');
    expect(screen.queryByText(/Version pinned/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
  });
});
