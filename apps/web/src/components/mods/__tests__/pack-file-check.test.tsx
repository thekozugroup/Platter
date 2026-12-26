import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModpackDetail, ModpackFileCheck, ModpackVersion, Server } from '@platter/shared';
import { PackUpdates } from '@/components/mods/pack-updates';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';

const current: ModpackVersion = {
  id: 'old00001',
  name: 'Arcadia 1.2',
  versionNumber: '1.2',
  versionType: 'release',
  gameVersions: ['1.21.1'],
  loaders: ['fabric'],
  datePublished: '2026-02-01T00:00:00Z',
  size: 1024,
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
  versions: [current],
  current,
  update: null,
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
  status: 'running',
  permissions: ['server.view', 'files.read'],
  variables: {
    TYPE: 'MODRINTH',
    MODRINTH_MODPACK: 'ArcadiaX',
    MODRINTH_VERSION: current.id,
    VERSION: '1.21.1',
    MODRINTH_LOADER: 'fabric',
  },
};
const empty = { count: 0, paths: [] };
const clean: ModpackFileCheck = {
  projectId: 'ArcadiaX',
  versionId: current.id,
  checkedAt: '2026-02-03T09:00:00Z',
  complete: true,
  expected: 2,
  matched: 2,
  hashedBytes: 4096,
  missing: empty,
  changed: empty,
  unsafe: empty,
  unchecked: empty,
  excluded: { optional: 0, clientOnly: 0, other: 0, overridden: 0, unverifiable: 0 },
};
const button = (name: string) => screen.getByRole('button', { name });
const start = () => button('Check server mods');
const metadata = () => button('Check for pack updates');

function setup(initial = server, catalog = detail) {
  const client = createQueryClient(),
    user = userEvent.setup();
  const get = vi
    .spyOn(api, 'get')
    .mockImplementation(async (path) => (path.endsWith('/modpack') ? { modpack: null } : catalog));
  const post = vi.spyOn(api, 'post').mockResolvedValue(clean);
  const view = (item: Server) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <PackUpdates server={item} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(view(initial));
  const update = (changes: Partial<Server>) => rerender(view({ ...server, ...changes }));
  async function lookup() {
    await user.click(metadata());
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/servers/srv_1/modpack/versions', expect.anything()),
    );
    await waitFor(() => expect(metadata()).not.toHaveAttribute('aria-disabled', 'true'));
  }
  return { user, get, post, update, lookup, client };
}
afterEach(() => {
  vi.restoreAllMocks();
});

it('requires fresh metadata and a deliberate transfer, even for readers without an update or newer version', async () => {
  const { user, lookup, post } = setup();
  expect(screen.queryByText('Check server mods')).toBeNull();
  await lookup();
  const trigger = await screen.findByRole('button', { name: 'Check server mods' });
  expect(trigger).toHaveAccessibleDescription(
    /Downloads .*old00001.*installer record.*without uploading or running/,
  );
  expect(post).not.toHaveBeenCalled();
  await user.click(trigger);
  expect(await screen.findByText(/2 of 2 eligible JARs matched/)).toBeVisible();
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith(
    '/servers/srv_1/modpack/check-files',
    {
      projectId: 'ArcadiaX',
      expectedVersion: current.id,
      currentSize: current.size,
      gameVersion: '1.21.1',
      loader: 'fabric',
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(button('Check again')).toHaveFocus();
  // A previous panel version has no installer metadata.
  expect(screen.getByText(/2 of 2 eligible/)).not.toHaveTextContent(/installer record/i);
  expect(screen.getByText(/skip incompatible mods/)).toBeVisible();
  expect(screen.queryByText('Review change')).toBeNull();
});

const bootAttempt = {
  state: 'attempted',
  attemptedAt: '2026-02-03T08:58:00Z',
  readyAt: null,
  settingsChanged: false,
  loader: 'unavailable',
} as const;
const bootReady = { ...bootAttempt, state: 'ready', readyAt: '2026-02-03T08:59:00Z' } as const;
const noBoot = {
  ...bootAttempt,
  state: 'unknown',
  attemptedAt: null,
  settingsChanged: null,
} as const;

it.each([
  [{ ...noBoot, state: 'staged' }, 'Version saved.'],
  [noBoot, 'No startup record'],
  [bootAttempt, 'No readiness signal was recorded.'],
  [
    { ...bootReady, loader: 'same' },
    'The startup log matches the pack’s Minecraft and loader versions',
  ],
  [{ ...bootReady, loader: 'different' }, 'differs from the pack.'],
  [bootReady, 'Couldn’t verify the running loader version.'],
  [{ ...bootAttempt, settingsChanged: true }, 'Java or memory settings have changed'],
] as const)('announces current and historical startup details for %s', async (boot, note) => {
  const { user, lookup, post } = setup({
    ...server,
    permissions: ['server.view', 'files.read', 'console.read'],
  });
  post.mockResolvedValueOnce({
    ...clean,
    boot: { ...boot, raw: 'PRIVATE-DATA' },
    installerRecord: 'different',
  });
  await lookup();
  start().focus();
  await user.keyboard('{Enter}');
  const message = await screen.findByText(/The installer record lists a different/);
  const report = message.closest('[role=status]');
  expect(report).toHaveTextContent(note);
  expect(report).toHaveTextContent(/eligible JARs matched/);
  expect(report).not.toHaveTextContent(/PRIVATE-DATA/);
  if (boot.state === 'ready')
    expect(report?.querySelector('time[datetime="2026-02-03T08:59:00Z"]')).not.toBeNull();
  if (boot.state === 'attempted')
    expect(report?.querySelector('time[datetime="2026-02-03T08:58:00Z"]')).not.toBeNull();
  expect(button('Check again')).toHaveFocus();
  expect(screen.getByText(/readiness signal cannot tell you/)).toBeVisible();
});

it('leads with a running loader conflict even when every eligible JAR matches', async () => {
  const { user, lookup, post } = setup({
    ...server,
    permissions: ['server.view', 'files.read', 'console.read'],
  });
  post.mockResolvedValue({
    ...clean,
    boot: { ...bootReady, loader: 'different', settingsChanged: true },
    installerRecord: 'different',
  });
  await lookup();
  await user.click(start());
  const warning = await screen.findByText(/logged Minecraft or loader version/);
  const status = warning.closest('[role=status]');
  expect(status?.firstElementChild).toBe(warning);
  expect(status).toHaveTextContent('Java or memory settings have changed');
  expect(status).toHaveTextContent('installer record lists a different release');
  expect(status).toHaveTextContent('2 of 2 eligible JARs matched');
  expect(status).toHaveTextContent('Minecraft reported ready');
  expect(status).not.toHaveTextContent('For a new pin');
});

it('keeps historical evidence separate from log access and live comparisons', async () => {
  const { user, lookup, post, update } = setup();
  post.mockResolvedValueOnce({ ...clean, boot: bootAttempt });
  await lookup();
  await user.click(start());
  await screen.findByText(/Ask the server owner to check the startup log/);
  update({ status: 'offline', permissions: ['server.view', 'files.read', 'console.read'] });
  post.mockResolvedValueOnce({ ...clean, boot: { ...bootReady, loader: 'same' } });
  await user.click(start());
  await screen.findByText(/Minecraft reported ready/);
  expect(screen.queryByText(/startup log matches/)).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
});

it('discards loader details and previous file data on loss of console access or a new boot', async () => {
  const access = {
    permissions: ['server.view', 'files.read', 'console.read'] as Server['permissions'],
  };
  const { user, post, lookup, update } = setup({ ...server, ...access });
  post.mockResolvedValue({ ...clean, boot: { ...bootReady, loader: 'different' } });
  await lookup();
  await user.click(start());
  await screen.findByText(/differs from the pack/);
  update({});
  expect(screen.queryByText(/differs from the pack/)).toBeNull();
  expect(screen.queryByText(/eligible JARs matched/)).toBeNull();
  await user.click(start());
  await screen.findByText(/Minecraft reported ready/);
  expect(screen.queryByText(/differs from the pack/)).toBeNull();
  update({ ...access, startedAt: '2026-02-03T09:58:00Z' });
  expect(screen.queryByText(/eligible JARs matched/)).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
});

it.each([
  { ...noBoot, loader: 'same' },
  { ...bootAttempt, readyAt: bootReady.readyAt },
  { ...bootReady, readyAt: null },
  { ...bootReady, readyAt: '2026-01-01T00:00:00Z' },
])('rejects contradictory boot evidence %s', async (boot) => {
  const { post, user, lookup } = setup();
  post.mockResolvedValueOnce({ ...clean, boot });
  await lookup();
  await user.click(start());
  await screen.findByText(/Could not verify server mods/);
  expect(screen.queryByText(/eligible JARs matched/)).toBeNull();
});

it.each([
  ['different', 'The installer record lists a different release.'],
  ['missing', 'No installer record found. This can happen before the first start.'],
  ['unavailable', 'Couldn’t read the installer record.'],
] as const)(
  'announces a %s installer record even if all eligible JARs match',
  async (installerRecord, note) => {
    const { user, lookup, post, update } = setup();
    post.mockResolvedValueOnce({ ...clean, installerRecord, recordedVersion: 'DO-NOT-SHOW' });
    await lookup();
    start().focus();
    await user.keyboard('{Enter}');
    const message = await screen.findByText(note);
    expect(message).toBeVisible();
    expect(message.closest('[role=status]')).toHaveTextContent(/2 of 2 eligible JARs matched/);
    expect(screen.getByText(/cannot confirm that the pack installed or started/)).toBeVisible();
    expect(screen.queryByText(/DO-NOT-SHOW/)).toBeNull();
    if (installerRecord === 'different') {
      expect(message.closest('[role=status]')).toHaveTextContent(
        /check again after the next start/,
      );
      expect(screen.getByText(/record can be edited/)).toBeVisible();
    }
    expect(post).toHaveBeenCalledOnce();
    expect(button('Check again')).toHaveFocus();
    update({ permissions: ['server.view'] });
    expect(message).not.toBeInTheDocument();
    expect(metadata()).toHaveFocus();
  },
);

it('rejects arbitrary installer record values without rendering their contents', async () => {
  const { user, lookup, post } = setup();
  post.mockResolvedValueOnce({ ...clean, installerRecord: 'DO-NOT-SHOW' });
  await lookup();
  await user.click(start());
  expect(await screen.findByRole('alert')).toHaveTextContent(/Could not verify/);
  expect(screen.queryByText(/DO-NOT-SHOW|2 of 2 eligible/)).toBeNull();
  expect(post).toHaveBeenCalledOnce();
});

it('separates missing, changed, unsafe and unfinished checks from exclusions, including bounded path samples', async () => {
  const { user, post, lookup } = setup({ ...server, status: 'install_failed' });
  post.mockResolvedValueOnce({
    ...clean,
    installerRecord: 'same',
    expected: 38,
    matched: 2,
    complete: false,
    missing: { count: 33, paths: Array.from({ length: 30 }, (_, i) => `mods/${i}.jar`) },
    changed: { count: 1, paths: ['mods/changed.jar'] },
    unsafe: { count: 1, paths: ['mods/link.jar'] },
    unchecked: { count: 1, paths: ['mods/timeout.jar'] },
    excluded: { optional: 3, clientOnly: 4, other: 1, unverifiable: 2, overridden: 7 },
  });
  await lookup();
  await user.click(start());
  expect(await screen.findByText(/2 of 38 eligible JARs matched/)).toHaveTextContent(
    /33 missing from disk, 1 changed, 1 unsafe, 1 unchecked/,
  );
  expect(screen.getByText(/installer record lists the configured release/)).toBeVisible();
  expect(screen.getByText(/record can be edited/)).toBeVisible();
  expect(screen.getByText(/3 optional/)).toHaveTextContent(
    /4 client-only.*2 unverifiable.*7 overridden/,
  );
  for (const label of [
    'Missing from disk (33)',
    'Changed (1)',
    'Unsafe paths (1)',
    'Unchecked (1)',
  ]) {
    await user.click(screen.getByText(label));
  }
  expect(screen.getByText(/first 30 of 33/)).toBeVisible();
  expect(screen.getByRole('list', { name: 'Missing from disk (33)' }).children).toHaveLength(30);
  expect(screen.getByText('mods/link.jar')).toBeVisible();
  expect(screen.getByRole('list', { name: 'Unsafe paths (1)' })).toHaveAttribute('tabindex', '0');
  expect(screen.getByText(/time limit/)).toBeVisible();
});

it('distinguishes zero eligible files from a successful match and discards a stale report on a failed recheck', async () => {
  const { lookup, user, post } = setup({ ...server, status: 'offline' });
  post
    .mockResolvedValueOnce({
      ...clean,
      complete: false,
      installerRecord: 'different',
      expected: 0,
      matched: 0,
      hashedBytes: 0,
      excluded: { ...clean.excluded, clientOnly: 5 },
    })
    .mockRejectedValueOnce(new ApiError({ status: 409, code: 'conflict', message: 'SECRET path' }));
  await lookup();
  await user.click(start());
  expect(await screen.findByText(/No eligible JARs/)).toBeVisible();
  expect(screen.getByText(/installer record lists a different release/)).toBeVisible();
  expect(screen.getByText(/5 client-only/)).toBeVisible();
  await user.click(button('Check again'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Check for pack updates again/);
  expect(
    screen.queryByText(/No eligible JARs|SECRET|5 client-only|lists a different release/),
  ).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
});

it('cancels an active read, rejects a different release and permits an explicit retry', async () => {
  const { post, user, lookup } = setup({ ...server, status: 'crashed' });
  post
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValueOnce({ ...clean, versionId: 'other001' });
  await lookup();
  await user.click(start());
  await user.click(await screen.findByRole('button', { name: 'Cancel file check' }));
  expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  expect(await screen.findByText(/File check cancelled/)).toBeVisible();
  await user.click(start());
  expect(await screen.findByRole('alert')).toHaveTextContent(/Could not verify/);
  expect(post).toHaveBeenCalledTimes(2);
  await user.click(button('Retry file check'));
  expect(await screen.findByText(/2 of 2 eligible/)).toBeVisible();
});

it('stops reading on permission loss and removes results on server, lifecycle or pin changes', async () => {
  const { update, user, post, lookup } = setup();
  post.mockReturnValueOnce(new Promise(() => {}));
  await lookup();
  await user.click(start());
  await screen.findByRole('button', { name: 'Cancel file check' });
  update({ permissions: ['server.view'] });
  await waitFor(() => expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true));
  expect(metadata()).toHaveFocus();
  update({});
  await user.click(start());
  await screen.findByText(/2 of 2 eligible/);
  update({ status: 'starting' });
  expect(screen.queryByText(/2 of 2 eligible|Check server mods/)).toBeNull();
  update({});
  expect(start()).toBeEnabled();
  update({ variables: { ...server.variables, MODRINTH_VERSION: 'other001' } });
  expect(screen.queryByText(/2 of 2 eligible|Check server mods/)).toBeNull();
  update({ id: 'srv_2' });
  expect(screen.queryByText('Check server mods')).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
});

it('explains missing verification metadata before any disk check or download', async () => {
  const { lookup, post } = setup(server, {
    ...detail,
    current: { ...current, fileChecksAvailable: false },
  });
  await lookup();
  expect(await screen.findByText(/published SHA-512 checksum/)).toBeVisible();
  expect(screen.queryByText('Look for extra JARs')).toBeNull();
  expect(screen.queryByText('Check server mods')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it.each([
  ['limits', /2,048 required mod JARs/, false],
  ['index', /read the pack index/, false],
  ['metadata', /direct Modrinth release/, false],
  ['overrides', /bundled files replace/, false],
  ['scratch', /free space/, true],
  ['integrity', /failed its checksum/, true],
  ['SECRET', /Could not verify/, true],
  ['unknown', /cannot verify this archive/, false],
] as const)(
  'offers safe guidance for %s and waits for a deliberate transfer',
  async (reason, hint, retry) => {
    const { lookup, post, user } = setup();
    post.mockRejectedValueOnce(
      new ApiError({
        status: 503,
        code: 'service_unavailable',
        message: 'SECRET',
        details: { packCheck: [reason], paths: ['SECRET'] },
        ...(reason === 'unknown' ? { retryable: false } : {}),
      }),
    );
    await lookup();
    await user.click(start());
    expect(await screen.findByRole('alert')).toHaveTextContent(hint);
    expect(screen.queryByText(/SECRET/)).toBeNull();
    if (!retry) {
      const dismiss = button('Dismiss file check error');
      expect(dismiss).toHaveAccessibleDescription(hint);
      expect(dismiss).toHaveFocus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(start()).toHaveFocus();
      expect(post).toHaveBeenCalledOnce();
    }
    await user.click(retry ? button('Retry file check') : start());
    expect(await screen.findByText(/2 of 2 eligible/)).toBeVisible();
    expect(post).toHaveBeenCalledTimes(2);
  },
);

it('never checks oversized archives, legacy pins, unsupported states or missing rights', async () => {
  const { lookup, post, update } = setup({ ...server, permissions: ['files.read'] });
  await lookup();
  expect(screen.queryByText('Check server mods')).toBeNull();
  expect(screen.queryByText('Look for extra JARs')).toBeNull();
  for (const status of ['suspended', 'starting', 'stopping', 'provisioning'] as const) {
    update({ status });
    expect(screen.queryByText('Check server mods')).toBeNull();
    expect(screen.queryByText('Look for extra JARs')).toBeNull();
  }
  update({ variables: { ...server.variables, MODRINTH_VERSION: '1.2' } });
  await lookup();
  expect(await screen.findByText(/requires an exact pack version/)).toBeVisible();
  expect(screen.queryByText('Look for extra JARs')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});
it('shows the transfer limit and makes no request for a release larger than 256 MiB', async () => {
  const { post, lookup } = setup(server, {
    ...detail,
    current: { ...current, size: 256 * 1024 * 1024 + 1 },
  });
  await lookup();
  expect(await screen.findByText(/archives up to 256 MiB/)).toBeVisible();
  expect(screen.queryByText('Look for extra JARs')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('coalesces a rapid double activation into at most one outstanding transfer', async () => {
  const { post, lookup } = setup();
  post.mockReturnValue(new Promise(() => {}));
  await lookup();
  const action = start();
  fireEvent.click(action);
  fireEvent.click(action);
  expect(post).toHaveBeenCalledOnce();
});

it('rejects a malformed file report and keeps permission and rate errors actionable', async () => {
  const { user, post, lookup } = setup();
  post
    .mockResolvedValueOnce({
      ...clean,
      matched: 1,
      changed: { count: 1, paths: ['../SECRET.jar'] },
    })
    .mockResolvedValueOnce({ ...clean, matched: 0 })
    .mockRejectedValueOnce(new ApiError({ status: 403, code: 'forbidden', message: 'SECRET' }))
    .mockRejectedValueOnce(new ApiError({ status: 429, code: 'rate_limited', message: 'SECRET' }));
  await lookup();
  await user.click(start());
  expect(await screen.findByRole('alert')).toHaveTextContent(/Could not verify/);
  for (const message of [/Could not verify/, /permissions/, /Wait a minute/]) {
    await user.click(button('Retry file check'));
    expect(await screen.findByText(message)).toBeVisible();
  }
  expect(screen.queryByText(/eligible JARs matched|SECRET/)).toBeNull();
  expect(post).toHaveBeenCalledTimes(4);
});

it('does not use catalog inference in place of the exact server configuration', async () => {
  const { lookup, post } = setup({
    ...server,
    variables: { ...server.variables, VERSION: 'LATEST', MODRINTH_LOADER: '' },
  });
  await lookup();
  expect(await screen.findByText(/requires an exact pack version/)).toBeVisible();
  expect(screen.queryByText('Look for extra JARs')).toBeNull();
  expect(screen.queryByText('Check server mods')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

const extraOption = () => screen.getByRole('checkbox', { name: 'Look for extra JARs' });
const personal = { count: 1, paths: ['mods/Personal.JAR'], complete: true };
it('requires explicit consent for a separate filename inventory and drops unsolicited paths', async () => {
  const { user, post, lookup, client } = setup();
  post.mockResolvedValue({ ...clean, extraJars: personal });
  await lookup();
  expect(extraOption()).not.toBeChecked();
  expect(extraOption()).toHaveAccessibleDescription(
    /filenames directly.*optional and client-only.*does not read the contents/,
  );
  await user.click(start());
  await screen.findByText(/2 of 2 eligible/);
  expect(post.mock.calls[0]?.[1]).not.toHaveProperty('includeExtraJars');
  expect(screen.queryByText('mods/Personal.JAR')).toBeNull();
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain('Personal.JAR');
  extraOption().focus();
  await user.keyboard(' ');
  expect(extraOption()).toBeChecked();
  expect(extraOption()).toHaveFocus();
  expect(screen.queryByText(/2 of 2 eligible/)).toBeNull();
  expect(post).toHaveBeenCalledOnce();
  await user.tab();
  expect(start()).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(await screen.findByText(/1 extra JAR found/)).toBeVisible();
  expect(post.mock.calls[1]?.[1]).toEqual({
    ...(post.mock.calls[0]?.[1] as Record<string, unknown>),
    includeExtraJars: true,
  });
  expect(screen.getByText(/local mods you added/)).toBeVisible();
  await user.click(screen.getByText('Extra JARs (1)'));
  expect(screen.getByText('mods/Personal.JAR')).toBeVisible();
  await user.click(extraOption());
  await user.click(extraOption());
  expect(screen.queryByText(/Personal.JAR|extra JAR found/)).toBeNull();
  expect(post).toHaveBeenCalledTimes(2);
});

it.each([
  [null, 'Extra JAR scan unavailable.'],
  [undefined, 'Extra JAR scan unavailable.'],
  [{ ...empty, complete: false }, 'Partial filename scan. No extra JARs found so far.'],
  [{ ...empty, complete: true }, 'No extra JARs found.'],
] as const)(
  'reports absent, incomplete or complete extra scans independently (%o)',
  async (extraJars, status) => {
    const { user, post, lookup } = setup();
    post.mockResolvedValue({ ...clean, extraJars });
    await lookup();
    await user.click(extraOption());
    await user.click(start());
    const outcome = await screen.findByText(status);
    expect(outcome.closest('[role=status]')).toHaveTextContent('2 of 2 eligible JARs matched.');
    expect(screen.queryByText(/local mods you added/)).toBeNull();
  },
);

it('does not discount extra JARs when no required hashes qualify, and marks partial counts as lower bounds', async () => {
  const { user, post, lookup } = setup();
  const paths = Array.from(
    { length: 30 },
    (_, i) => `mods/extra-${String(i).padStart(2, '0')}.jar`,
  );
  post.mockResolvedValue({
    ...clean,
    complete: false,
    expected: 0,
    matched: 0,
    hashedBytes: 0,
    extraJars: { count: 35, paths, complete: false },
  });
  await lookup();
  await user.click(extraOption());
  await user.click(start());
  const result = await screen.findByText(/At least 35 extra JARs found/);
  expect(result.closest('[role=status]')).toHaveTextContent('No eligible JARs to check.');
  await user.click(screen.getByText('Extra JARs found so far (35)'));
  expect(screen.getByRole('list', { name: 'Extra JARs found so far (35)' }).children).toHaveLength(
    30,
  );
  expect(screen.getByText(/first 30 of 35/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /remove|delete/i })).toBeNull();
});

it('aborts a consent change mid-request and keeps paths hidden after permission loss', async () => {
  const { lookup, post, user, update } = setup();
  let done!: (r: ModpackFileCheck) => void;
  post
    .mockReturnValueOnce(
      new Promise((resolve) => {
        done = resolve;
      }),
    )
    .mockResolvedValue({ ...clean, extraJars: personal });
  await lookup();
  await user.click(extraOption());
  await user.click(start());
  await screen.findByRole('button', { name: 'Cancel file check' });
  await user.click(extraOption());
  expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  done({ ...clean, extraJars: personal });
  expect(await screen.findByText('File check cancelled.')).toBeVisible();
  expect(screen.queryByText('mods/Personal.JAR')).toBeNull();
  await user.click(extraOption());
  await user.click(start());
  await screen.findByText(/1 extra JAR found/);
  update({ permissions: ['server.view'] });
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByText('mods/Personal.JAR')).toBeNull();
  update({});
  expect(extraOption()).not.toBeChecked();
  expect(post).toHaveBeenCalledTimes(2);
});

it('clears old paths during a recheck, rejects malformed results and accepts a fresh inventory', async () => {
  const { lookup, post, user, client } = setup();
  const cachedCheck = () =>
    client
      .getQueryCache()
      .getAll()
      .find((q) => q.queryKey.includes('check-files'))?.state.data;
  let finish!: (r: ModpackFileCheck) => void;
  post
    .mockResolvedValueOnce({ ...clean, extraJars: personal })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ ...clean, extraJars: { ...personal, paths: ['mods/Weather.jar'] } });
  await lookup();
  await user.click(extraOption());
  await user.click(start());
  await screen.findByText(/1 extra JAR found/);
  expect(cachedCheck()).toMatchObject({ extraJars: personal });
  await user.click(button('Check again'));
  expect(await screen.findByRole('button', { name: 'Cancel file check' })).toHaveFocus();
  expect(cachedCheck()).toBeUndefined();
  finish({ ...clean, extraJars: { ...personal, paths: ['mods/../PRIVATE.jar'] } });
  expect(await screen.findByText(/Could not verify server mods/)).toBeVisible();
  expect(screen.queryByText(/PRIVATE|Personal.JAR|eligible JARs matched/)).toBeNull();
  expect(cachedCheck()).toBeUndefined();
  await user.click(button('Retry file check'));
  await user.click(await screen.findByText('Extra JARs (1)'));
  expect(screen.getByText('mods/Weather.jar')).toBeVisible();
  expect(screen.queryByText('mods/Personal.JAR')).toBeNull();
  expect(post).toHaveBeenCalledTimes(3);
});
