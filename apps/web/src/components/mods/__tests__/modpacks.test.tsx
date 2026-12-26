import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Backup, ModpackDetail, ModpackVersion, Server } from '@platter/shared';
import { packMemoryHint } from '@/components/mods/pack-runtime';
import { PackPicker, type PackChoice } from '@/components/mods/pack-picker';
import { PackUpdates } from '@/components/mods/pack-updates';
import { BackupPack, backupReview } from '@/components/servers/backup-pack';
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

// Ark mounts the dialog before its focus trap and Escape listener are active.
// Exercise keyboard dismissal after focus enters it, and wait for the portal
// to close before looking up controls on the underlying page.
async function dismissReview(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
}

function Picker() {
  const [choice, setChoice] = useState<PackChoice | null>(null);
  return <PackPicker choice={choice} onChange={setChoice} memoryHint={packMemoryHint(4096, {})} />;
}

// Follow the same cache key as the server page after the API stages a pin.
function LiveReview({ initial = server }: { initial?: Server }) {
  const { data } = useQuery({
    queryKey: queryKeys.servers.detail(server.id),
    initialData: initial,
    queryFn: async () => initial,
    enabled: false,
  });
  return <PackUpdates server={data} />;
}

function renderWithApi(
  ui: React.ReactNode,
  data: ModpackDetail = detail,
  backups: Backup[] = [],
  state?: unknown,
) {
  const client = createQueryClient();
  const get = vi.spyOn(api, 'get').mockImplementation(async (path) => {
    if (path.endsWith('/modpack')) return { modpack: null };
    if (path.endsWith('/backups')) return { data: backups };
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
      <MemoryRouter initialEntries={[{ pathname: '/', state }]}>{ui}</MemoryRouter>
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
    const choose = await screen.findByRole('button', { name: 'Choose Arcadia' });
    expect(choose).toHaveAccessibleDescription(/arcadia.*New biomes.*840 downloads/);
    await user.click(choose);
    const versions = await screen.findByRole('combobox', { name: 'Pack version' });
    expect(versions).toHaveValue(update.id);
    expect(screen.getByText(/Java heap 3.2 GB of 4.0 GB/)).toHaveTextContent(
      /memory needs on Modrinth/,
    );
    expect(versions).not.toHaveAccessibleDescription(/Arcadia 1\.3/);
    expect(within(versions).getByRole('option', { name: /1\.3 · Stable/ })).toHaveTextContent(
      'Fabric · 1.21.1',
    );
    expect(versions).toHaveAccessibleDescription(/Fabric · Minecraft 1.21.1/);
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

describe('updates from the server list', () => {
  const packUpdate = {
    serverId: server.id,
    projectId: detail.project.id,
    expectedVersion: current.id,
    versionId: update.id,
  };

  it('refreshes an explicit suggestion before offering review without downloading or pinning', async () => {
    const { get, post } = renderWithApi(<PackUpdates server={server} />, detail, [], {
      packUpdate,
    });
    expect(await screen.findByRole('button', { name: 'Review update' })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: 'Target version' })).toHaveValue(update.id);
    expect(get).toHaveBeenCalledWith('/servers/srv_1/modpack/versions', {
      query: { includeReleaseNotes: true },
      signal: expect.any(AbortSignal),
    });
    expect(post).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each([
    { MODRINTH_MODPACK: 'https://modrinth.com/modpack/arcadia/version/1.2', MODRINTH_VERSION: '' },
    { MODRINTH_MODPACK: 'arcadia', MODRINTH_VERSION: '1.2' },
  ])(
    'checks the canonical release before accepting a legacy suggestion (%o)',
    async (variables) => {
      const { post, get } = renderWithApi(
        <PackUpdates server={{ ...server, variables }} />,
        detail,
        [],
        { packUpdate },
      );
      expect(await screen.findByRole('button', { name: 'Review update' })).toBeEnabled();
      expect(get).toHaveBeenCalledWith('/servers/srv_1/modpack/versions', expect.anything());
      expect(screen.getByRole('combobox', { name: 'Target version' })).toHaveValue(update.id);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([null, { ...current, id: 'other001' }])(
    'rejects a legacy suggestion with a missing or changed current release (%o)',
    async (resolved) => {
      const variables = { MODRINTH_MODPACK: 'arcadia', MODRINTH_VERSION: '1.2' };
      const { get, post } = renderWithApi(
        <PackUpdates server={{ ...server, variables }} />,
        { ...detail, current: resolved },
        [],
        { packUpdate },
      );
      await screen.findByText(/changed since you checked the server list/);
      expect(get).toHaveBeenCalledWith('/servers/srv_1/modpack/versions', expect.anything());
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('does not send a suggested lookup if the server is no longer pinned', async () => {
    const variables = { MODRINTH_MODPACK: 'arcadia' };
    const { get, post } = renderWithApi(
      <PackUpdates server={{ ...server, variables }} />,
      detail,
      [],
      { packUpdate },
    );
    await screen.findByText(/changed since you checked the server list/);
    expect(get).not.toHaveBeenCalledWith('/servers/srv_1/modpack/versions', expect.anything());
    expect(post).not.toHaveBeenCalled();
  });

  it.each([{ projectId: 'another1' }, { expectedVersion: 'another1' }, { versionId: 'another1' }])(
    'never substitutes another release after the suggestion changes (%o)',
    async (changed) => {
      const { user, post } = renderWithApi(<PackUpdates server={server} />, detail, [], {
        packUpdate: { ...packUpdate, ...changed },
      });
      await screen.findByText(/changed since you checked the server list/);
      expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
      expect(await screen.findByRole('button', { name: 'Review update' })).toBeEnabled();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('ignores navigation state for another server', () => {
    const { get, post } = renderWithApi(<PackUpdates server={server} />, detail, [], {
      packUpdate: { ...packUpdate, serverId: 'srv_2' },
    });
    expect(get.mock.calls.some(([path]) => path.endsWith('/versions'))).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('Modrinth file comparison', () => {
  const report = {
    current: { required: 22, optional: 1, bytes: 1000 },
    target: { required: 3, optional: 1, bytes: 500 },
    removed: { count: 20, paths: ['mods/pine.jar', 'mods/<script>.jar'] },
    changed: { count: 2, paths: ['mods/valley.jar', 'mods/meadow.jar'] },
    added: { count: 1, paths: ['mods/peaks.jar'] },
    unchanged: 1,
  };

  describe('optional server config check', () => {
    const operator: Server = {
      ...server,
      permissions: [...server.permissions, 'server.view', 'files.read'],
    };
    const empty = { count: 0, paths: [] };
    const local = {
      checkedAt: '2026-04-15T14:00:00Z',
      complete: true,
      hashedBytes: 1024,
      omitted: 0,
      matchedTarget: 4,
      matchedCurrent: 3,
      pending: 2,
      missing: empty,
      modified: empty,
      conflicts: empty,
      removedModified: empty,
      unsafe: empty,
      unchecked: empty,
    };
    const compare = () => screen.getByRole('button', { name: 'Compare pack files' });
    const consent = () => screen.getByRole('checkbox', { name: 'Check server config files' });
    async function setup(initial = operator) {
      const api = renderWithApi(<LiveReview initial={initial} />);
      await api.user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
      await screen.findByRole('button', { name: 'Compare pack files' });
      return api;
    }
    it.each([
      { VERSION: 'LATEST', MODRINTH_LOADER: 'fabric' },
      { VERSION: '1.21.1', MODRINTH_LOADER: '' },
    ])(
      'keeps archive comparison available without an exact configured game and loader (%j)',
      async (variables) => {
        const { user, post } = await setup({
          ...operator,
          variables: { ...operator.variables, ...variables },
        });
        post.mockResolvedValueOnce(report);
        expect(screen.queryByRole('checkbox', { name: 'Check server config files' })).toBeNull();
        await user.click(compare());
        await screen.findByText('Pack index');
        expect(post.mock.calls[0]![1]).not.toHaveProperty('checkLocalConfig');
      },
    );

    it('omits the opt-in by default and discards unsolicited local results', async () => {
      const { user, post } = await setup({
        ...operator,
        variables: { ...operator.variables, MODRINTH_LOADER: ' Fabric ' },
      });
      post.mockResolvedValue({ ...report, localConfig: local });
      expect(consent()).not.toBeChecked();
      await user.click(compare());
      await screen.findByText('Pack index');
      expect(post.mock.calls[0]![1]).not.toHaveProperty('checkLocalConfig');
      expect(screen.queryByText('Server config')).toBeNull();
      await user.click(consent());
      expect(screen.queryByText('Pack index')).toBeNull();
      expect(post).toHaveBeenCalledOnce();
      await user.click(compare());
      await screen.findByText(/No config issues/);
      expect(post.mock.calls[1]![1]).toHaveProperty('checkLocalConfig', true);
      expect(screen.getByText(/target matches/)).toHaveTextContent(
        /4 target matches.*3 matches with only.*2 new files/,
      );
      await user.click(consent());
      expect(screen.queryByText('Server config')).toBeNull();
      expect(screen.getByRole('button', { name: 'Review update' })).toBeEnabled();
    });
    it('keeps incomplete findings visible when collapsed and separates local issues', async () => {
      const { user, post } = await setup({ ...operator, status: 'running' });
      const finding = { count: 1, paths: ['config/<script>.toml'] };
      post.mockResolvedValue({
        ...report,
        localConfig: {
          ...local,
          complete: false,
          omitted: 3,
          missing: finding,
          modified: finding,
          removedModified: finding,
          conflicts: { ...finding, count: 31 },
          unsafe: finding,
          unchecked: finding,
        },
      });
      consent().focus();
      await user.keyboard('[Space]');
      expect(consent()).toBeChecked();
      expect(post).not.toHaveBeenCalled();
      await user.click(compare());
      await screen.findByText(/Incomplete check.*34 files to review/);
      const findings = within(screen.getByRole('region', { name: 'Server config findings' }));
      expect(findings.getByText(/3 paths omitted/)).toBeVisible();
      expect(findings.getAllByRole('list', { hidden: true })).toHaveLength(6);
      await user.click(findings.getByText(/conflict with existing files/));
      expect(findings.getByText(/Showing the first 1 of 31/)).toBeVisible();
      expect(
        findings.getByRole('list', { name: /conflict with existing files/ }),
      ).toHaveTextContent('config/<script>.toml');
      await user.click(screen.getByRole('button', { name: 'Hide comparison' }));
      expect(screen.getByText(/Incomplete check.*34 files to review/)).toBeVisible();
      expect(screen.queryByRole('region', { name: 'Server config findings' })).toBeNull();
    });
    it.each([null, undefined, { complete: true }])(
      'does not infer a clean check from an unavailable report (%o)',
      async (localConfig) => {
        const { user, post } = await setup();
        post.mockResolvedValue({ ...report, localConfig });
        await user.click(consent());
        await user.click(compare());
        expect(await screen.findByText(/Check unavailable/)).toBeVisible();
        expect(screen.getByText('Pack index')).toBeVisible();
        expect(screen.queryByText(/No config issues/)).toBeNull();
      },
    );
    it('distinguishes an empty scope from a check with skipped paths', async () => {
      const { user, post } = await setup({ ...operator, status: 'install_failed' });
      const zero = { ...local, matchedTarget: 0, matchedCurrent: 0, pending: 0, hashedBytes: 0 };
      post.mockResolvedValueOnce({ ...report, localConfig: zero }).mockResolvedValueOnce({
        ...report,
        localConfig: { ...zero, complete: false, omitted: 1 },
      });
      await user.click(consent());
      await user.click(compare());
      await screen.findByText(/Neither pack lists bundled config files/);
      await user.click(consent());
      await user.click(consent());
      await user.click(compare());
      await screen.findByText(/Some paths could not be verified/);
      expect(screen.queryByText(/No config issues/)).toBeNull();
    });
    it('retains the checked time after stopping and clears the old report during a recheck', async () => {
      const { user, post, client } = await setup({ ...operator, status: 'running' });
      post
        .mockResolvedValueOnce({ ...report, localConfig: local })
        .mockImplementation(() => new Promise(() => {}));
      await user.click(consent());
      await user.click(compare());
      const checked = await screen.findByText(/^Checked /);
      expect(checked).toHaveAttribute('dateTime', local.checkedAt);
      client.setQueryData(queryKeys.servers.detail(server.id), operator);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Review update' })).toBeEnabled(),
      );
      expect(checked).toBeVisible();
      await user.click(screen.getByRole('button', { name: /Recheck.*download/ }));
      expect(checked).not.toBeInTheDocument();
      const cancel = await screen.findByRole('button', { name: 'Cancel comparison' });
      expect(cancel).toHaveFocus();
      await user.click(cancel);
      expect(await screen.findByText(/Comparison cancelled/)).toBeVisible();
      expect(screen.queryByText(/No config issues/)).toBeNull();
      expect(post).toHaveBeenCalledTimes(2);
    });

    it('aborts when consent is withdrawn or the release changes', async () => {
      const { user, post } = await setup();
      post.mockImplementation(() => new Promise(() => {}));
      await user.click(consent());
      await user.click(compare());
      await user.click(consent());
      await waitFor(() => expect(post.mock.calls[0]![2]?.signal?.aborted).toBe(true));
      await user.click(consent());
      await user.click(compare());
      await user.selectOptions(
        screen.getByRole('combobox', { name: 'Target version' }),
        preview.id,
      );
      await waitFor(() => expect(post.mock.calls[1]![2]?.signal?.aborted).toBe(true));
      expect(screen.queryByRole('checkbox', { name: 'Check server config files' })).toBeNull();
      await user.selectOptions(screen.getByRole('combobox', { name: 'Target version' }), update.id);
      expect(consent()).not.toBeChecked();
      expect(post).toHaveBeenCalledTimes(2);
    });
    it.each([
      { ...operator, permissions: server.permissions },
      { ...operator, status: 'starting' as const },
    ])(
      'drops reports and consent when permissions or status stop allowing checks',
      async (restricted) => {
        const { client, user, post } = await setup({ ...operator, status: 'crashed' });
        post.mockResolvedValue({ ...report, localConfig: local });
        await user.click(consent());
        await user.click(compare());
        await screen.findByText('Server config');
        client.setQueryData(queryKeys.servers.detail(server.id), restricted);
        await waitFor(() => expect(screen.queryByText('Server config')).toBeNull());
        expect(screen.queryByRole('checkbox', { name: 'Check server config files' })).toBeNull();
        expect(compare()).toBeVisible();
        client.setQueryData(queryKeys.servers.detail(server.id), operator);
        await waitFor(() => expect(consent()).not.toBeChecked());
        expect(post).toHaveBeenCalledOnce();
      },
    );
  });

  it('keeps same-path warnings visible when collapsed and renders a separate safe sample', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post.mockResolvedValueOnce({
      ...report,
      reusedJars: { count: 2, paths: ['mods/<script>.jar'] },
      serverProperties: 'changed',
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    const group = await screen.findByRole('region', { name: 'Same-name JAR changes' });
    expect(group).toHaveTextContent(/optional server JARs/);
    expect(group).toHaveTextContent(/JARs supplied only by bundled overrides/);
    await user.click(screen.getByText('Changed JARs at the same path (2)'));
    expect(group).toHaveTextContent(/Showing the first 1 of 2/);
    expect(group.querySelector('script')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Hide comparison' }));
    expect(screen.getByText(/2 JARs changed without a rename/)).toBeVisible();
    expect(screen.getByText(/pack changes server.properties/)).toBeVisible();
    expect(post).toHaveBeenCalledOnce();
  });

  it('warns about replacing local files even with no bundled changes', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    const empty = { count: 0, paths: [] };
    post.mockResolvedValueOnce({
      ...report,
      serverProperties: 'removed',
      reusedJars: empty,
      overrides: {
        current: { count: 1, bytes: 1 },
        target: { count: 1, bytes: 1 },
        removed: empty,
        added: empty,
        changed: empty,
        unchanged: 1,
      },
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    expect(await screen.findByText(/even when the bundled file is unchanged/)).toBeVisible();
    expect(screen.getByText(/installer may remove your local copy/)).toBeVisible();
    expect(screen.queryByText(/changed without a rename/)).toBeNull();
  });

  it('separates bundled overrides from indexed files and keeps names as inert text', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post.mockResolvedValueOnce({
      ...report,
      loaderVersions: { current: '0.16.0', target: '0.17.2' },
      overrides: {
        current: { count: 2, bytes: 600 },
        target: { count: 3, bytes: 800 },
        removed: { count: 0, paths: [] },
        added: { count: 1, paths: ['config/trails.toml'] },
        changed: { count: 1, paths: ['config/<script>.txt'] },
        unchanged: 1,
      },
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    const bundle = await screen.findByRole('region', { name: 'Bundled server overrides' });
    expect(bundle).toHaveTextContent(/2 files .*3 files .*1 unchanged/);
    expect(screen.getByText('0.16.0')).toBeVisible();
    expect(screen.getByText('0.17.2')).toBeVisible();
    await user.click(screen.getByText('Changed overrides (1)'));
    expect(screen.getByText('config/<script>.txt')).toBeVisible();
    expect(bundle.querySelector('script')).toBeNull();
    expect(screen.queryByText('Removed overrides (0)')).toBeNull();
    expect(screen.getByText('Removed (20)')).toBeVisible();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('distinguishes an unavailable override report from two verified empty sets', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post.mockResolvedValueOnce({
      ...report,
      serverProperties: 'unavailable',
      loaderVersions: { current: null, target: '0.17.2' },
      overrides: null,
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    expect(await screen.findByText(/Bundled server overrides could not be compared/)).toBeVisible();
    expect(
      screen.getByText(/Could not check whether the pack supplies server.properties/),
    ).toBeVisible();
    expect(screen.getByText('version unavailable')).toBeVisible();
    expect(screen.getByText('Fabric loader version comparison unavailable.')).toBeVisible();
    expect(screen.queryByText(/loader changes from/)).toBeNull();
    expect(screen.queryByText(/Neither release includes/)).toBeNull();
    expect(screen.getByText('Removed (20)')).toBeVisible();
  });

  it('keeps a loader and override-only change in the collapsed summary', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    const empty = { count: 0, paths: [] };
    post.mockResolvedValueOnce({
      ...report,
      changed: empty,
      removed: empty,
      added: empty,
      unchanged: 1,
      loaderVersions: { current: '0.16.0', target: '0.17.2' },
      overrides: {
        current: { count: 1, bytes: 10 },
        target: { count: 1, bytes: 10 },
        removed: empty,
        added: empty,
        changed: { count: 1, paths: ['config/difficulty.toml'] },
        unchanged: 0,
      },
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    await user.click(await screen.findByRole('button', { name: 'Hide comparison' }));
    const summary = screen.getByRole('button', { name: 'Show comparison' });
    expect(summary).toHaveAccessibleDescription(/0 removed · 0 changed · 0 added/);
    expect(summary).toHaveAccessibleDescription(/Bundled overrides · 1 changed/);
    expect(summary).toHaveAccessibleDescription(/Fabric loader changes from 0.16.0 to 0.17.2/);
    expect(screen.queryByRole('region', { name: 'Bundled server overrides' })).toBeNull();
  });

  it('compares on request before stopping a running server and never stages a change', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={{ ...server, status: 'running' }} />);
    post.mockResolvedValueOnce(report);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const compare = await screen.findByRole('button', { name: 'Compare pack files' });
    expect(post).not.toHaveBeenCalled();
    expect(compare).toHaveAccessibleDescription(/Downloads 234 KB to the panel host/);
    compare.focus();
    await user.keyboard('{Enter}');
    await screen.findByText(/20 removed · 2 changed · 1 added · 1 unchanged/);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      '/servers/srv_1/modpack/compare',
      {
        projectId: detail.project.id,
        expectedVersion: current.id,
        versionId: update.id,
        currentSize: current.size,
        targetSize: update.size,
        gameVersion: '1.21.1',
        loader: 'fabric',
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(compare).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Review update' })).toBeDisabled();
    await user.click(screen.getByText('Removed (20)'));
    expect(screen.getByText('mods/<script>.jar')).toBeVisible();
    expect(screen.getByText('Showing the first 2 of 20 paths.')).toBeVisible();
    await user.click(compare);
    expect(screen.getByText('Configured release')).not.toBeVisible();
    await user.click(compare);
    expect(screen.getByText('Configured release')).toBeVisible();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('cancels an active transfer on request or when the selected release changes', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post.mockImplementation(
      (_path, _body, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Cancelled', 'AbortError')),
          );
        }),
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const compare = await screen.findByRole('button', { name: 'Compare pack files' });
    await user.click(compare);
    await user.click(await screen.findByRole('button', { name: 'Cancel comparison' }));
    expect(post.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect(await screen.findByText(/Comparison cancelled\./)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Target version' }), preview.id);
    await waitFor(() => expect(post.mock.calls[1]![2]?.signal?.aborted).toBe(true));
    expect(screen.queryByText(/Downloading and verifying/)).toBeNull();
    expect(screen.queryByText(/Cancelled/)).toBeNull();
  });

  it.each([403, 409])(
    'discards a stale review and returns focus to the update check after %i',
    async (status) => {
      const { user, post } = renderWithApi(<PackUpdates server={server} />);
      const message = status === 403 ? 'Access has changed.' : 'The pin changed.';
      post.mockRejectedValueOnce(
        new ApiError({ code: status === 403 ? 'forbidden' : 'conflict', status, message }),
      );
      const check = screen.getByRole('button', { name: 'Check for pack updates' });
      await user.click(check);
      await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(check).toHaveFocus();
      expect(screen.queryByRole('button', { name: 'Retry comparison' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
      await user.click(check);
      expect(await screen.findByRole('button', { name: 'Review update' })).toBeEnabled();
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the version review usable after a comparison error and retries only on demand', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post
      .mockRejectedValueOnce(new Error('The pack archive was unreadable.'))
      .mockResolvedValueOnce(report);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    await screen.findByText(/You can still review the version on Modrinth/);
    expect(screen.getByRole('button', { name: 'Review update' })).toBeEnabled();
    expect(post).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Retry comparison' }));
    await screen.findByText('Target release');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('keeps version selection available when a download lacks verification data', async () => {
    const target = { ...update, fileChecksAvailable: false };
    const { user, post } = renderWithApi(<PackUpdates server={server} />, {
      ...detail,
      update: target,
      versions: [target, current],
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await screen.findByText(/Comparison unavailable.*SHA-512/);
    expect(screen.queryByRole('button', { name: 'Compare pack files' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Review update' })).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps a usable review and dismisses a rejected index without another download', async () => {
    const { user, post } = renderWithApi(<PackUpdates server={server} />);
    post.mockRejectedValueOnce(
      new ApiError({
        code: 'service_unavailable',
        status: 503,
        message: 'PRIVATE PATH',
        retryable: false,
        details: { packCheck: ['index'] },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Compare pack files' }));
    const dismiss = await screen.findByRole('button', { name: 'Dismiss comparison error' });
    expect(dismiss).toHaveAccessibleDescription(/pack index/);
    expect(screen.queryByText(/PRIVATE PATH/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Review update' })).toBeEnabled();
    await user.click(dismiss);
    expect(await screen.findByRole('button', { name: 'Compare pack files' })).toHaveFocus();
    expect(post).toHaveBeenCalledOnce();
  });

  it('explains an oversized archive without attempting the download', async () => {
    const large = { ...update, size: 256 * 1024 * 1024 + 1 };
    const { user, post } = renderWithApi(<PackUpdates server={server} />, {
      ...detail,
      update: large,
      versions: [large, current],
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await screen.findByText(/supports archives up to 256 MiB each/);
    expect(screen.queryByRole('button', { name: 'Compare pack files' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Review update' })).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('Modrinth version review', () => {
  it('shows skipped releases before pinning even without comparison, then resets when the target changes', async () => {
    const large = { ...update, size: 256 * 1024 * 1024 + 1 };
    const previous = { ...current, id: 'older123', versionNumber: '1.1' };
    const { user, post, get } = renderWithApi(<PackUpdates server={server} />, {
      ...detail,
      update: large,
      versions: [large, previous, current],
      releaseNotes: [
        { id: large.id, intervening: 2, text: 'Upgrade your world first.', truncated: false },
        { id: previous.id, intervening: null, text: null, truncated: false },
        { id: current.id, intervening: null, text: null, truncated: false },
      ],
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Release notes' }));
    expect(screen.getByText(/2 skipped releases are missing/)).toBeVisible();
    expect(screen.getByText(/Upgrade your world/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Compare pack files' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Review update' }));
    const prompt = await screen.findByRole('alertdialog');
    expect(prompt).toHaveTextContent('skips 2 stable releases');
    await dismissReview(user, prompt);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Target version' }), previous.id);
    expect(screen.queryByText(/Upgrade your world/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Release notes' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(get.mock.calls.filter(([path]) => path.endsWith('/versions'))).toHaveLength(1);
    expect(post).not.toHaveBeenCalled();
  });

  it('checks on demand and sends the reviewed pin only after explicit confirmation', async () => {
    const { user, get, post, client } = renderWithApi(<LiveReview />);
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
    const key = queryKeys.servers.detail(server.id);
    const updated = client.getQueryData<Server>(key)!;
    client.setQueryData(key, { ...updated, status: 'running' });
    await waitFor(() => expect(screen.queryByText(/Start the server to apply/)).toBeNull());
  });

  it('does not present an automatic heap size when reviewing a custom configuration', async () => {
    const variables = { ...server.variables, MEMORY: '6G' };
    const { user, post } = renderWithApi(<PackUpdates server={{ ...server, variables }} />);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const hint = await screen.findByText(/Custom Java heap/);
    expect(hint).toHaveTextContent('below the 4.0 GB limit');
    expect(hint).not.toHaveTextContent('3.2 GB');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps heap guidance aligned with small and large servers and explicit JVM options', () => {
    expect(packMemoryHint(1024, {})).toMatch(/512 MB of 1.0 GB/);
    expect(packMemoryHint(16384, {})).toMatch(/14 GB of 16 GB/);
    expect(packMemoryHint(4096, { MEMORY: '4096' })).toMatch(/Unitless values are bytes/);
    expect(packMemoryHint(4096, { MEMORY: '2M' })).toMatch(/larger than 2 MiB/);
    expect(packMemoryHint(4096, { MEMORY: '4095M' })).toMatch(/Java can round the heap up/);
    expect(packMemoryHint(4096, { MEMORY: '1536M' })).toMatch(/Custom Java heap/);
    for (const values of [{ INIT_MEMORY: '1G' }, { MAX_MEMORY: '5G' }, { JVM_OPTS: '-Xmx2G' }]) {
      expect(packMemoryHint(4096, values)).toMatch(/Custom Java heap/);
    }
  });

  it('keeps keyboard focus and a manual choice on recheck and fails closed after withdrawal', async () => {
    const { user, get } = renderWithApi(<PackUpdates server={server} />);
    const check = screen.getByRole('button', { name: 'Check for pack updates' });
    await user.tab();
    expect(check).toHaveFocus();
    await user.keyboard('{Enter}');
    const target = await screen.findByRole('combobox', { name: 'Target version' });
    expect(check).toHaveFocus();
    await user.selectOptions(target, preview.id);
    await user.click(check);
    expect(await screen.findByRole('combobox', { name: 'Target version' })).toHaveValue(preview.id);
    get.mockResolvedValueOnce({ ...detail, versions: [update, current] });
    await user.click(check);
    expect(await screen.findByRole('combobox', { name: 'Target version' })).toHaveValue('');
    const review = screen.getByRole('button', { name: 'Review change' });
    expect(review).toBeDisabled();
    expect(review).toHaveAccessibleDescription(/no longer available/);
  });

  it('disambiguates two builds with the same version number during review', async () => {
    const sameNumber = { ...update, versionNumber: current.versionNumber };
    const { user } = renderWithApi(<PackUpdates server={server} />, {
      ...detail,
      versions: [sameNumber, current],
      update: sameNumber,
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Review update' }));
    const review = await screen.findByRole('alertdialog');
    expect(review).toHaveTextContent('ID old00001');
    expect(review).toHaveTextContent('ID new00001');
    expect(review).toHaveAccessibleDescription(/Make a backup first/);
  });

  it('distinguishes matching labels and wraps long release identifiers below the select', async () => {
    const versionNumber = 'release-2026.05.09-with-a-very-long-suffix';
    const first = { ...update, versionNumber, name: 'Winter edition' };
    const second = { ...first, id: 'new00002' };
    const { user } = renderWithApi(<PackUpdates server={server} />, {
      ...detail,
      versions: [first, second, current],
      update: first,
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const target = await screen.findByRole('combobox', { name: 'Target version' });
    expect(target).toHaveAccessibleDescription(/Winter edition.*release-2026.*long-suffix/);
    const option = within(target).getByRole('option', { name: /ID new00002/ });
    expect(option).not.toHaveTextContent('Fabric');
    await user.selectOptions(target, option);
    expect(target).toHaveValue(second.id);
    expect(target).toHaveAccessibleDescription(/ID new00002/);
  });

  it('keeps Java 25 visible at the point of confirmation for recent Minecraft releases', async () => {
    const variables = { ...server.variables, VERSION: '26.1.1', JAVA_VERSION: '25' };
    const release = { ...update, gameVersions: ['26.1.1'] };
    const { user } = renderWithApi(<PackUpdates server={{ ...server, variables }} />, {
      ...detail,
      versions: [release],
      update: release,
      current: { ...current, gameVersions: release.gameVersions },
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Review update' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/26\.1\.1.*Java 25 required/);
  });

  it('looks up an older release by exact link without forwarding tracking data or offering a different pack', async () => {
    const { user, get, post } = renderWithApi(<PackUpdates server={server} />);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByText('Find a specific version'));
    const input = screen.getByRole('textbox', { name: 'Version ID, number or link' });
    const submit = screen.getByRole('button', { name: 'Find version' });
    await user.click(input);
    await user.paste('https://modrinth.com/modpack/another/version/older123');
    expect(submit).toBeDisabled();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    await user.clear(input);
    await user.paste('https://modrinth.com/modpack/arcadia/version/older123?private=hidden');
    const old = {
      ...current,
      id: 'older123',
      name: 'Arcadia Original',
      versionNumber: '0.9+build',
      datePublished: '2024-06-01T00:00:00Z',
    };
    get.mockResolvedValueOnce({ ...detail, versions: [old, ...detail.versions] });
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/Found 0\.9\+build/)).toHaveFocus();
    expect(get).toHaveBeenCalledWith('/servers/srv_1/modpack/versions', {
      query: { includeReleaseNotes: true, requestedVersion: old.id },
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByRole('combobox', { name: 'Target version' })).toHaveValue(old.id);
    await user.click(screen.getByRole('button', { name: 'Review change' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('older build');
    expect(dialog).toHaveTextContent('ID older123');
    expect(post).not.toHaveBeenCalled();
    await dismissReview(user, dialog);
    await user.click(await screen.findByRole('button', { name: 'Recent versions' }));
    expect(await screen.findByRole('combobox', { name: 'Target version' })).toHaveValue(update.id);
    expect(screen.getByText(/A newer stable release/)).toHaveFocus();
  });

  it('never substitutes the newest release for a missing or already configured ID', async () => {
    const { user, get, post } = renderWithApi(<PackUpdates server={server} />);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByText('Find a specific version'));
    const input = screen.getByRole('textbox', { name: 'Version ID, number or link' });
    await user.type(input, 'vanished{Enter}');
    expect(await screen.findByText(/release was not found/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Review change' })).toBeDisabled();
    await user.clear(input);
    get.mockResolvedValueOnce({ ...detail, versions: [current, update] });
    await user.type(input, current.id + '{Enter}');
    expect(await screen.findByText(/already configured/)).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Target version' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Review change' })).toBeDisabled();
    await user.clear(input);
    get.mockRejectedValueOnce(new Error('Removed from Modrinth'));
    await user.type(input, '0.9+build{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not find this version');
    expect(screen.getByText(/Check the version ID or return/)).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['1.12.2', '8'],
    ['1.17.1', '16'],
    ['1.20.1', '17'],
  ])('shows Java for Minecraft %s and any required runtime change', async (game, java) => {
    const variables = { ...server.variables, VERSION: game, JAVA_VERSION: '8' };
    const release = { ...update, gameVersions: [game] };
    const { user } = renderWithApi(<PackUpdates server={{ ...server, variables }} />, {
      ...detail,
      versions: [release],
      update: release,
      current: { ...current, gameVersions: [game] },
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    await user.click(await screen.findByRole('button', { name: 'Review update' }));
    const review = await screen.findByRole('alertdialog');
    expect(review).toHaveTextContent('Java ' + java);
    if (java !== '8') expect(review).toHaveTextContent('switch from Java 8 to Java ' + java);
    if (java === '8')
      expect(review).toHaveTextContent(/bundled Java 8 build lacks recent security fixes/);
    if (java === '16') expect(review).toHaveTextContent(/no longer receives security updates/);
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
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('older build');
    await dismissReview(user, dialog);
    expect(post).not.toHaveBeenCalled();
  });

  it('explains a running server and blocks the write', async () => {
    const { user } = renderWithApi(<PackUpdates server={{ ...server, status: 'running' }} />);
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const review = await screen.findByRole('button', { name: 'Review update' });
    expect(review).toBeDisabled();
    expect(review).toHaveAccessibleDescription(/Stop the server/);
  });

  it.each([
    [detail, /A newer stable release is available · 1\.3/],
    [{ ...detail, update: null }, /No newer stable release matches/],
    [{ ...detail, update: null, current: null }, /Configured version unknown/],
  ] as const)(
    'announces the permitted version result for a viewer without exposing actions or file details (%#)',
    async (data, result) => {
      const { user, post } = renderWithApi(
        <PackUpdates server={{ ...server, permissions: ['server.view'] }} />,
        data,
      );
      await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
      expect(await screen.findByText(result)).toHaveAttribute('role', 'status');
      expect(screen.getByText(/Read-only access/)).toBeVisible();
      expect(
        screen.queryByRole('button', { name: /Review|Compare|Check server mods|Take a backup/i }),
      ).toBeNull();
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByText(/Find a specific version/)).toBeNull();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('does not offer a pin with only one of the required permissions', async () => {
    const { user } = renderWithApi(
      <PackUpdates server={{ ...server, permissions: ['files.write'] }} />,
    );
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    expect(await screen.findByText(/requires permission/)).toBeInTheDocument();
    expect(screen.queryByText(/A newer stable release/)).toBeNull();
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
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      /cannot verify what this server last ran/,
    );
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

describe('Backups during a pack review', () => {
  const owner = {
    ...server,
    permissions: [...server.permissions, 'backups.read', 'backups.create'],
  } satisfies Server;
  const archive = {
    id: 'bkp_1',
    serverId: server.id,
    name: 'Before a Modrinth pack change',
    status: 'pending',
    sizeBytes: null,
    checksum: null,
    automatic: false,
    locked: false,
    error: null,
    createdById: null,
    createdAt: current.datePublished,
    completedAt: null,
  } satisfies Backup;
  const upgraded: Server = {
    ...server,
    variables: { ...server.variables, TYPE: 'MODRINTH', MODRINTH_VERSION: update.id },
    permissions: [...server.permissions, 'backups.read', 'backups.restore', 'server.view'],
  };
  const pinAtBackup = { project: detail.project.id, version: current.id };
  const completed: Backup = { ...archive, status: 'completed', configuredModpack: pinAtBackup };
  const olderDetail = { ...detail, current: update, update: null, versions: [current, update] };
  const openRecovery = async (result: ModpackDetail = olderDetail) => {
    const harness = renderWithApi(
      <Routes>
        <Route
          path="/"
          element={<BackupPack server={upgraded} backup={completed} busy={false} />}
        />
        <Route path="/servers/srv_1/mods" element={<LiveReview initial={upgraded} />} />
      </Routes>,
      result,
      [completed],
    );
    expect(screen.getByText(/Configured at backup/)).toHaveTextContent(/ArcadiaX.*old00001/);
    await harness.user.click(
      screen.getByRole('link', { name: /Review pack version for Before a Modrinth pack change/ }),
    );
    expect(await screen.findByText(/was configured at backup time/)).toHaveTextContent(/old00001/);
    expect(screen.getByText(completed.name)).toBeVisible();
    expect(harness.get.mock.calls.some(([path]) => path.endsWith('/versions'))).toBe(false);
    await harness.user.click(screen.getByRole('button', { name: 'Check backup version' }));
    return harness;
  };

  it('checks the exact backup ID on demand, then requires a separate pin confirmation', async () => {
    const { user, get, post } = await openRecovery();
    const summary = await screen.findByRole('group', { name: 'Backup version' });
    expect(summary).toHaveTextContent('1.2 · Stable');
    expect(summary).toHaveTextContent('ID old00001');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(get).toHaveBeenCalledWith('/servers/srv_1/modpack/versions', {
      query: { includeReleaseNotes: true, requestedVersion: current.id },
      signal: expect.any(AbortSignal),
    });
    await user.click(screen.getByRole('button', { name: 'Review change' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Arcadia · 1.3 → 1.2');
    expect(dialog).toHaveTextContent('Pinning it does not restore any files');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({
      ...upgraded,
      variables: { ...upgraded.variables, MODRINTH_VERSION: current.id },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Pin version' }));
    await screen.findByText(/Version pinned/);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/servers/srv_1/modpack/version', {
      projectId: detail.project.id,
      versionId: current.id,
      expectedVersion: update.id,
      loader: 'fabric',
      gameVersion: '1.21.1',
    });
    expect(screen.queryByText('Check backup version')).toBeNull();
  });

  it.each([
    { project: { ...detail.project, id: 'another1' } },
    { versions: [preview, current] },
    { versions: [{ ...current, loaders: ['forge'] as const }] },
    { versions: [{ ...current, gameVersions: ['1.20.1'] }] },
    { current: preview },
  ] satisfies Partial<ModpackDetail>[])(
    'rejects a conflicting response and only browses on demand %#',
    async (conflict) => {
      const { user, get, post } = await openRecovery({ ...olderDetail, ...conflict });
      await screen.findByText(/Could not verify the backup version/);
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Review/ })).toBeNull();
      get.mockResolvedValueOnce(olderDetail);
      await user.click(screen.getByRole('button', { name: 'Recent versions' }));
      expect(await screen.findByRole('combobox', { name: 'Target version' })).toHaveValue('');
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('withdraws the hint if the backup disappears or its record changes', async () => {
    const { user, client, post } = await openRecovery();
    await user.click(await screen.findByRole('button', { name: 'Review change' }));
    await screen.findByRole('alertdialog');
    client.setQueryData(queryKeys.backups.all(upgraded.id), { data: [] });
    await screen.findByText(/backup could not be verified/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check backup version' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Open backups' })).toBeVisible();
    expect(screen.queryByText(completed.name)).toBeNull();
    client.setQueryData(queryKeys.backups.all(upgraded.id), { data: [completed] });
    expect(await screen.findByRole('button', { name: 'Review change' })).toBeEnabled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('withdraws an open recovery review if backup access changes', async () => {
    const { user, client, post } = await openRecovery();
    await user.click(await screen.findByRole('button', { name: 'Review change' }));
    await screen.findByRole('alertdialog');
    client.setQueryData(queryKeys.servers.detail(upgraded.id), {
      ...upgraded,
      permissions: upgraded.permissions.filter((value) => value !== 'backups.restore'),
    });
    await screen.findByText(/settings or your access changed/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects stale, malformed and unrelated navigation state', () => {
    const state = {
      ...pinAtBackup,
      expectedVersion: update.id,
      serverId: upgraded.id,
      backupId: archive.id,
    };
    expect(backupReview(upgraded, state)).toEqual(state);
    for (const invalid of [
      null,
      'https://example.com',
      { ...state, backupId: '../../archives' },
      { ...state, project: 'another1' },
      { ...state, version: update.id },
      { ...state, version: 'snapshot' },
      { ...state, version: 'https://example.com/path?secret' },
      { ...state, expectedVersion: preview.id },
      { ...state, serverId: 'srv_2' },
    ])
      expect(backupReview(upgraded, invalid)).toBeNull();
    for (const missing of upgraded.permissions) {
      const permissions = upgraded.permissions.filter((permission) => permission !== missing);
      expect(backupReview({ ...upgraded, permissions }, state)).toBeNull();
    }
  });

  it('hides untrusted metadata and only links completed, different versions of this pack', () => {
    renderWithApi(
      <>
        <BackupPack server={upgraded} busy={false} backup={archive} />
        <BackupPack
          server={upgraded}
          busy={false}
          backup={{ ...completed, configuredModpack: null }}
        />
        <BackupPack
          server={upgraded}
          busy={false}
          backup={{ ...completed, configuredModpack: { ...pinAtBackup, version: 'bad?secret' } }}
        />
        <BackupPack
          server={upgraded}
          busy={false}
          backup={{ ...completed, configuredModpack: { ...pinAtBackup, project: 'another1' } }}
        />
        <BackupPack
          server={upgraded}
          busy={false}
          backup={{ ...completed, configuredModpack: { ...pinAtBackup, version: update.id } }}
        />
        <BackupPack server={upgraded} busy backup={completed} />
      </>,
    );
    expect(screen.queryByText(/secret/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getAllByText(/Configured at backup/)).toHaveLength(3);
  });

  const route = '/servers/srv_1/backups';
  const review = () => screen.findByRole('button', { name: 'Review update' });
  const take = () => screen.findByRole('button', { name: 'Take a backup' });
  const pin = () => screen.getByRole('button', { name: 'Pin version' });
  const key = queryKeys.backups.all(server.id);
  const setup = async (actor: Server = owner, existing: Backup[] = []) => {
    const result = renderWithApi(<LiveReview initial={actor} />);
    const { user, get, post } = result;
    const rows = [...existing];
    get.mockImplementation(async (path) => (path === route ? { data: [...rows] } : detail));
    post.mockImplementation(async (path) => {
      if (path !== route)
        return { ...server, variables: { ...server.variables, MODRINTH_VERSION: update.id } };
      const backup = { ...archive, id: 'bkp_' + (rows.length + 1) };
      rows.unshift(backup);
      return backup;
    });
    await user.click(screen.getByRole('button', { name: 'Check for pack updates' }));
    const trigger = await review();
    expect(get.mock.calls.some(([path]) => path === route)).toBe(false);
    await user.click(trigger);
    await screen.findByRole('alertdialog');
    expect(post).not.toHaveBeenCalled();
    return { ...result, rows };
  };

  it.each(['backups.read', 'backups.create'] as const)(
    'does not load or offer backups with only %s',
    async (grant) => {
      const { get } = await setup({ ...server, permissions: [...server.permissions, grant] });
      expect(get.mock.calls.some(([path]) => path === route)).toBe(false);
      expect(screen.queryByRole('button', { name: 'Take a backup' })).toBeNull();
      expect(pin()).toBeEnabled();
    },
  );

  it('does not require an optional backup or start one on pin', async () => {
    const { user, post } = await setup();
    expect(await take()).toBeEnabled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/pin the previous pack version/);
    await user.click(pin());
    expect(post).toHaveBeenCalledExactlyOnceWith(
      '/servers/srv_1/modpack/version',
      expect.objectContaining({ versionId: update.id }),
    );
  });

  it('moves keyboard focus to the status while the request is pending', async () => {
    const { user, post, rows } = await setup();
    let finish!: (backup: Backup) => void;
    post.mockReturnValueOnce(
      new Promise<Backup>((resolve) => {
        finish = resolve;
      }),
    );
    (await take()).focus();
    await user.keyboard('{Enter}{Enter}');
    expect(await screen.findByText(/backup is in progress/)).toHaveFocus();
    expect(post).toHaveBeenCalledTimes(1);
    expect(pin()).toBeDisabled();
    const completed = {
      ...archive,
      status: 'completed',
      completedAt: update.datePublished,
    } as const;
    rows.push(completed);
    finish(completed);
    expect(await screen.findByText(/Backup completed/)).toHaveFocus();
  });

  it('keeps one pending backup across Cancel and checks its own ID before letting the user pin', async () => {
    const { user, post, get, rows, client } = await setup(owner, [
      { ...archive, id: 'bkp_existing', status: 'completed' },
    ]);
    await user.dblClick(await take());
    expect(post).toHaveBeenCalledExactlyOnceWith(route, {
      name: archive.name,
      ignore: [],
      locked: false,
    });
    expect(pin()).toBeDisabled();
    expect(await take()).toBeDisabled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const calls = get.mock.calls.length;
    await client.invalidateQueries({ queryKey: key });
    expect(get).toHaveBeenCalledTimes(calls);
    await user.click(await review());
    expect(await take()).toBeDisabled();
    expect(pin()).toBeDisabled();
    rows[0] = { ...rows[0]!, status: 'completed', completedAt: update.datePublished };
    await client.invalidateQueries({ queryKey: key });
    expect(await screen.findByText(/Backup completed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take a backup' })).toBeNull();
    expect(pin()).toBeEnabled();
    expect(post).toHaveBeenCalledTimes(1);
    await user.click(pin());
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('shows a save warning on a completed archive and drops that result on cancel', async () => {
    const { user, rows, client, post } = await setup();
    await user.click(await take());
    rows[0] = {
      ...rows[0]!,
      status: 'completed',
      completedAt: update.datePublished,
      error: 'Check that game saves have resumed.',
    };
    await client.invalidateQueries({ queryKey: key });
    const notice = await screen.findByText(/with a warning/);
    expect(notice).toHaveTextContent('Check that game saves have resumed.');
    expect(pin()).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await user.click(await review());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Take a backup' })).toBeEnabled(),
    );
    expect(screen.queryByText(/Backup completed/)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('checks cached status again before offering a pin or another backup on reopen', async () => {
    const { user, rows, client, get, post } = await setup();
    await user.click(await take());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    client.setQueryData(key, { data: [{ ...rows[0]!, status: 'completed' }] });
    let finish!: (value: { data: Backup[] }) => void;
    get.mockReturnValueOnce(
      new Promise<{ data: Backup[] }>((resolve) => {
        finish = resolve;
      }),
    );
    await user.click(await review());
    expect(await screen.findByText('Checking backups…')).toBeInTheDocument();
    expect(screen.queryByText(/Backup completed/)).toBeNull();
    expect(pin()).toBeDisabled();
    finish({ data: rows });
    expect(await screen.findByText(/backup is in progress/)).toBeInTheDocument();
    expect(pin()).toBeDisabled();
    expect(await take()).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not carry a completed archive into a different target or server', async () => {
    const { user, rows, client, post } = await setup();
    await user.click(await take());
    await user.keyboard('{Escape}');
    const target = await screen.findByRole('combobox', { name: 'Target version' });
    rows[0] = { ...rows[0]!, status: 'completed', completedAt: update.datePublished };
    client.setQueryData(key, { data: [...rows] });
    await user.selectOptions(target, preview.id);
    await user.click(await screen.findByRole('button', { name: 'Review change' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Take a backup' })).toBeEnabled(),
    );
    expect(screen.queryByText(/Backup completed/)).toBeNull();
    await user.click(await take());
    rows[0] = { ...rows[0]!, status: 'completed', completedAt: update.datePublished };
    await client.invalidateQueries({ queryKey: key });
    expect(await screen.findByText(/Backup completed/)).toBeInTheDocument();
    client.setQueryData(queryKeys.servers.detail(server.id), { ...owner, id: 'srv_2' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('combobox', { name: 'Target version' })).toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('blocks pinning on backup failure until an explicit retry completes', async () => {
    const { user, post, rows, client } = await setup();
    await user.click(await take());
    rows[0] = { ...rows[0]!, status: 'failed' };
    await client.invalidateQueries({ queryKey: key });
    const retry = await screen.findByRole('button', { name: 'Retry backup' });
    expect(pin()).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
    await user.click(retry);
    expect(post).toHaveBeenCalledTimes(2);
    expect(pin()).toBeDisabled();
    rows[0] = { ...rows[0]!, status: 'completed', completedAt: update.datePublished };
    await client.invalidateQueries({ queryKey: key });
    expect(await screen.findByText(/Backup completed/)).toBeInTheDocument();
    expect(pin()).toBeEnabled();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('refuses to start a second archive while another backup is running', async () => {
    const { post } = await setup(owner, [{ ...archive, status: 'running' }]);
    expect(await take()).toBeDisabled();
    expect(pin()).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
  });

  it('stops polling and keeps the pin blocked if backup access is revoked mid-archive', async () => {
    const { user, client, get, post } = await setup();
    await user.click(await take());
    await screen.findByText(/backup is in progress/);
    client.setQueryData(queryKeys.servers.detail(server.id), server);
    expect(await screen.findByText(/operator with backup access/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take a backup' })).toBeNull();
    expect(pin()).toBeDisabled();
    const requests = get.mock.calls.length;
    await client.invalidateQueries({ queryKey: key });
    expect(get).toHaveBeenCalledTimes(requests);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not report an archive as ready on a failed or missing status check', async () => {
    const { user, rows, client, get, post } = await setup();
    await user.click(await take());
    await screen.findByText(/backup is in progress/);
    get.mockRejectedValueOnce(new Error('Status unavailable'));
    await client.invalidateQueries({ queryKey: key });
    const recheck = await screen.findByRole('button', { name: 'Check backup status' });
    expect(pin()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Retry backup' })).toBeNull();
    rows.length = 0;
    await user.click(recheck);
    expect(await screen.findByText(/backup is missing/)).toBeInTheDocument();
    expect(pin()).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
