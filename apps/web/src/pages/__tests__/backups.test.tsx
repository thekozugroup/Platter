import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Backup } from '@platter/shared';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';
import { toast } from '@/components/ui/toast';
import * as downloads from '@/lib/download';
import { BackupsPage } from '@/pages/server/BackupsPage';

const scope = vi.hoisted(() => ({
  server: {
    id: 'srv_a',
    name: 'Alpine',
    status: 'offline',
    variables: { MODRINTH_MODPACK: 'AlpineXX', MODRINTH_VERSION: 'Trail110' },
    permissions: [] as string[],
  },
}));
vi.mock('@/pages/server/ServerLayout', () => ({
  SECTION_HEADING: '',
  useServerScope: () => scope,
}));
vi.mock('@/hooks', () => import('@/hooks/use-backups'));
vi.mock('@/components/ui/toast', () => ({ toast: { create: vi.fn() } }));

function archive(id = 'first'): Backup {
  return {
    id,
    serverId: 'srv_a',
    name: 'Snapshot ' + id,
    status: 'completed',
    sizeBytes: 200,
    checksum: null,
    locked: false,
    automatic: false,
    error: null,
    createdById: null,
    createdAt: '2026-05-06T07:08:09.000Z',
    completedAt: '2026-05-06T07:10:00.000Z',
  };
}

function setup(permissions: string[], rows = [archive()]) {
  const user = userEvent.setup();
  const client = createQueryClient();
  const get = vi.spyOn(api, 'get').mockResolvedValue({ data: rows });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true, stoppedServer: false });
  const remove = vi.spyOn(api, 'delete').mockResolvedValue({ ok: true });
  scope.server = { ...scope.server, id: 'srv_a', permissions };
  const page = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <BackupsPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(page());
  const update = (access: string[], id = 'srv_a') => {
    scope.server = { ...scope.server, permissions: access, id };
    view.rerender(page());
  };
  return { client, get, post, remove, user, update, unmount: view.unmount };
}

afterEach(() => {
  vi.restoreAllMocks();
});
const read = 'backups.read';
const restore = 'backups.restore';
const create = 'backups.create';
const manage = 'backups.delete';

describe('Backup storage', () => {
  const base = {
    checkedAt: '2026-05-08T12:00:00.000Z',
    complete: true,
    checkedBackups: 1,
    recognizedFiles: 1,
    issues: [],
  };
  const button = () => screen.findByRole('button', { name: 'Check storage' });

  it('lets a reader check missing and leftover archives without verifying or deleting them', async () => {
    const { get, user, post, remove } = setup([read], [archive('bak_a')]);
    const check = await button();
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValueOnce({
      ...base,
      complete: false,
      recognizedFiles: 2,
      issues: [
        {
          backupId: 'bak_a',
          file: 'archive',
          reason: 'missing',
          sizeBytes: null,
          expectedSizeBytes: 100,
        },
        {
          backupId: 'bak_b',
          file: 'partial',
          reason: 'partial',
          sizeBytes: 1,
          expectedSizeBytes: null,
        },
        {
          backupId: 'bak_c',
          file: 'archive',
          reason: 'size_mismatch',
          sizeBytes: 10,
          expectedSizeBytes: 110,
        },
      ],
    });
    await user.click(check);
    expect(get).toHaveBeenLastCalledWith(
      '/servers/srv_a/backups/storage',
      expect.objectContaining({ signal: expect.any(AbortSignal), cache: 'no-store' }),
    );
    expect(await screen.findByText('Incomplete check · 3 issues shown')).toBeVisible();
    const list = screen.getByRole('list', { name: 'Storage issues' });
    expect(list).toHaveAttribute('tabindex', '0');
    expect(list).toHaveTextContent('Archive missing');
    expect(list).toHaveTextContent('Snapshot bak_a');
    expect(list).toHaveTextContent('bak_b.tar.gz.part');
    expect(list).toHaveTextContent('1 byte');
    expect(list).toHaveTextContent('10 bytes · expected 110 bytes');
    expect(screen.getByText(/at least 2 files found/)).toBeVisible();
    expect(screen.queryByText('No storage issues found')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Hide report' }));
    expect(check).toHaveFocus();
    expect(screen.queryByText('bak_b.tar.gz.part')).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('can inspect an empty list and never calls an incomplete or malformed response clean', async () => {
    const { user, get } = setup([read], []);
    const check = await button();
    get.mockResolvedValueOnce({ ...base, checkedBackups: 0, recognizedFiles: 0, complete: false });
    await user.click(check);
    expect(await screen.findByText('Incomplete check')).toBeVisible();
    expect(screen.getByText(/no backups yet/i)).toBeVisible();
    get.mockResolvedValueOnce({ ...base, issues: [{ backupId: 'other/unrelated/file' }] });
    await user.click(check);
    expect(await screen.findByText(/invalid storage report/i)).toBeVisible();
    expect(screen.queryByText('No storage issues found')).toBeNull();
    get.mockResolvedValueOnce({ ...base, checkedBackups: 0, recognizedFiles: 0 });
    await user.click(check);
    expect(await screen.findByText('No storage issues found')).toBeVisible();
    expect(screen.queryByText(/open its menu and choose Verify archive/)).toBeNull();
  });

  it('ignores delayed responses after cancellation, a row change and permission loss', async () => {
    const { get, user, client, update } = setup([read]);
    const check = await button();
    let resolve!: (value: unknown) => void;
    get.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    await user.click(check);
    const first = get.mock.calls.at(-1)?.[1]?.signal;
    await user.click(await screen.findByRole('button', { name: 'Cancel check' }));
    expect(first?.aborted).toBe(true);
    expect(check).toHaveFocus();
    get.mockResolvedValueOnce({ ...base, complete: false });
    await user.click(check);
    resolve(base);
    expect(await screen.findByText('Incomplete check')).toBeVisible();
    expect(screen.queryByText('No storage issues found')).toBeNull();
    client.setQueryData(queryKeys.backups.all('srv_a'), { data: [archive('bak_new')] });
    await waitFor(() => expect(screen.queryByText('Incomplete check')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Check storage' })).toHaveFocus(),
    );
    get.mockImplementationOnce(() => new Promise(() => {}));
    await user.click(await button());
    const active = get.mock.calls.at(-1)?.[1]?.signal;
    expect(active?.aborted).toBe(false);
    update([]);
    await waitFor(() => expect(active?.aborted).toBe(true));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Backups' })).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Check storage' })).toBeNull();
  });

  it('waits for writes and explains conflicts and rate limits with an explicit retry', async () => {
    const { get, client, user } = setup([read], [{ ...archive(), status: 'running' }]);
    expect(await button()).toBeDisabled();
    client.setQueryData(queryKeys.backups.all('srv_a'), { data: [archive()] });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Check storage' })).toBeEnabled(),
    );
    const check = await button();
    for (const [status, message] of [
      [409, /storage is busy or the backups changed/i],
      [429, /wait a minute/i],
      [403, /no longer have permission/i],
    ] as const) {
      get.mockRejectedValueOnce(new ApiError({ status, code: 'conflict', message: 'ignored' }));
      await user.click(check);
      expect(await screen.findByText(message)).toBeVisible();
    }
    expect(get).toHaveBeenCalledTimes(4);
  });
});

describe('Server backups', () => {
  it('keeps read-only downloads available and hides cached data when access changes', async () => {
    const { user, update, get } = setup([read]);
    await user.click(
      await screen.findByRole('button', { name: 'More actions for Snapshot first' }),
    );
    expect(await screen.findByRole('menuitem', { name: 'Download the archive' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /lock|delete/i })).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Take a backup' })).toBeNull();
    update([]);
    expect(screen.getByText(/permission to view backups/)).toBeVisible();
    expect(screen.queryByText('Snapshot first')).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
  it('labels a failed archive’s disabled Restore control and explains why', async () => {
    const { post, user } = setup([read, restore], [{ ...archive(), status: 'failed' }]);
    const button = await screen.findByRole('button', { name: /Restore — unavailable.*failed/ });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/Snapshot first/);
    button.focus();
    await user.keyboard('{Enter} ');
    expect(button).toHaveFocus();
    expect(post).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('jumps to the latest confirmed restore in this list after reopening the page', async () => {
    const recent = '2026-06-19T17:15:00.000Z';
    const prior = '2026-06-01T16:00:00.000Z';
    const { user, update } = setup(
      [read],
      [
        { ...archive('one'), lastRestoredAt: prior },
        ...['two', 'three', 'four', 'five'].map(archive),
        { ...archive('six'), lastRestoredAt: recent },
      ],
    );
    await user.click(
      await screen.findByRole('button', { name: 'Show latest restore in this list' }),
    );
    const stamps = screen.getAllByText(/Last restored/);
    expect(stamps).toHaveLength(2);
    expect(stamps[1]).toHaveFocus();
    expect(stamps[1]?.querySelector('time')).toHaveAttribute('datetime', recent);
    expect(screen.queryByText(/before starting the server/)).toBeNull();
    update([]);
    expect(screen.queryByText(/Last restored/)).toBeNull();
  });

  it('allows creation without reading archives and guards repeated form submissions', async () => {
    const { user, post, get } = setup([create]);
    let finish!: (backup: Backup) => void;
    post.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const name = screen.getByLabelText('Name');
    await user.type(name, 'My save');
    const form = name.closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/servers/srv_a/backups', {
      name: 'My save',
      ignore: [],
      locked: false,
    });
    finish(archive());
    await waitFor(() => expect(name).toHaveValue(''));
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByText('Snapshot first')).toBeNull();
  });
  it('withdraws confirmation on loss of permission and isolates other servers', async () => {
    const { user, update, post } = setup([read, restore]);
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toContainElement(
        document.activeElement as HTMLElement,
      ),
    );
    update([read]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    update([read, restore]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    update([read, restore], 'srv_b');
    expect(await screen.findByText('No backups yet')).toBeVisible();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
  it('protects all rows while restoring, then returns focus to the exact archive', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => archive(String(i)));
    const { user, post } = setup([read, restore, create], rows);
    let finish!: () => void;
    post.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ ok: true, stoppedServer: true });
      }),
    );
    const buttons = await screen.findAllByRole('button', { name: 'Restore' });
    const target = buttons.at(-1)!;
    expect(target).toHaveAccessibleDescription(/Snapshot 7/);
    await user.click(target);
    const dialog = within(await screen.findByRole('alertdialog'));
    const confirm = dialog.getByRole('button', { name: 'Stop the server and restore' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toBeDisabled());
    expect(dialog.getByRole('button', { name: 'Close' })).toBeVisible();
    expect(dialog.getByRole('checkbox')).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/servers/srv_a/backups/7/restore', { truncate: false });
    finish();
    const note = await screen.findByText(/Restored “Snapshot 7”/);
    await waitFor(() => expect(note).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Show restored backup' }));
    expect(note).toHaveFocus();
  });
  it('lets users close a pending restore without queuing another or moving focus on completion', async () => {
    const { user, post } = setup([read, restore, create], [archive(), archive('later')]);
    let finish!: () => void;
    post.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ ok: true, stoppedServer: false });
      }),
    );
    await user.click((await screen.findAllByRole('button', { name: 'Restore' }))[0]!);
    await user.click(screen.getByRole('checkbox', { name: 'Replace all server files' }));
    await user.click(screen.getByRole('button', { name: 'Replace files and restore' }));
    await user.click(await screen.findByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const restoring = await screen.findByText('Restoring');
    await waitFor(() => expect(restoring.closest('li')).toHaveFocus());
    expect(screen.getAllByText('Restore').every((b) => b.closest('button')?.disabled)).toBe(true);
    expect(screen.getByRole('button', { name: 'Take a backup' })).toBeDisabled();
    expect(post).toHaveBeenCalledWith('/servers/srv_a/backups/first/restore', { truncate: true });
    const input = screen.getByLabelText('Name');
    input.focus();
    finish();
    expect(await screen.findByText(/Restored “Snapshot first”/)).toBeVisible();
    expect(input).toHaveFocus();
  });
  it('explains a different pack pin and leaves full replacement off until chosen', async () => {
    const { user, post } = setup(
      [read, restore],
      [{ ...archive(), configuredModpack: { project: 'AlpineXX', version: 'Trail100' } }],
    );
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText(/configured version has since changed/)).toBeVisible();
    const checkbox = dialog.getByRole('checkbox', { name: 'Replace all server files' });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(/newer files.*mods.*duplicates.*new backup first/);
    await user.click(dialog.getByText('Replace all server files'));
    expect(checkbox).toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(/Deletes files added since this backup/);
    await user.keyboard('{Escape}');
    expect(post).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });
  it('withdraws deletion when an archive is locked during confirmation', async () => {
    const { client, remove, user } = setup([read, manage]);
    await user.click(
      await screen.findByRole('button', { name: 'More actions for Snapshot first' }),
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Delete backup' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
    client.setQueryData(queryKeys.backups.all('srv_a'), { data: [{ ...archive(), locked: true }] });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('Archive verification', () => {
  const ready = { ...archive(), checksum: 'b'.repeat(64), locked: true };
  const report = { entries: 1234, bytes: 1024, verifiedAt: '2026-09-02T13:15:00Z' };
  const actions = (id = 'first') =>
    screen.findByRole('button', { name: 'More actions for Snapshot ' + id });
  // The portal is visible before Ark moves focus and installs its key handlers.
  async function activeMenu(trigger: HTMLElement) {
    const menu = await screen.findByRole('menu', {
      name: trigger.getAttribute('aria-label') ?? '',
    });
    await waitFor(() => expect(menu).toHaveFocus());
    return within(menu);
  }

  async function dismiss(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement) {
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  }

  async function verify(user: ReturnType<typeof userEvent.setup>) {
    const button = await actions();
    await user.click(button);
    const menu = await activeMenu(button);
    await user.click(menu.getByRole('menuitem', { name: 'Verify archive' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    return button;
  }

  it('verifies only the requested archive with read access and reports expanded bytes', async () => {
    const { user, post, update } = setup([read], [ready]);
    post.mockResolvedValueOnce(report);
    await actions();
    expect(post).not.toHaveBeenCalled();
    await verify(user);
    const result = await screen.findByText(/1,234 entries · 1.0 KB expanded/);
    expect(result.querySelector('time')).toHaveAttribute('datetime', report.verifiedAt);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      '/servers/srv_a/backups/first/verify',
      {},
      { signal: expect.any(AbortSignal) },
    );
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    update([]);
    expect(screen.queryByText(/entries/)).toBeNull();
    update([read]);
    await actions();
    expect(screen.queryByText(/entries/)).toBeNull();
  });

  it.each([
    [ready, false, 'info', /Compare the saved file.*SHA-256/],
    [ready, true, 'error', /could not start.*Verify archive/i],
    [archive(), false, 'info', /no checksum/],
  ] as const)(
    'explains the browser handoff and a possible interruption %#',
    async (row, fail, type, description) => {
      const transfer = vi.spyOn(downloads, 'startDownload');
      if (fail) transfer.mockRejectedValue(new Error('Could not start the download.'));
      else transfer.mockResolvedValue();
      const { user } = setup([read], [row]);
      const trigger = await actions();
      await user.click(trigger);
      const menu = await activeMenu(trigger);
      vi.mocked(toast.create).mockClear();
      await user.click(menu.getByRole('menuitem', { name: 'Download the archive' }));
      await waitFor(() =>
        expect(toast.create).toHaveBeenCalledWith(
          expect.objectContaining({ type, description: expect.stringMatching(description) }),
        ),
      );
      expect(transfer).toHaveBeenCalledTimes(1);
      if (fail) {
        expect(await screen.findByText(/Could not start the download/i)).toBeVisible();
        expect(screen.queryByText(/track or cancel/)).toBeNull();
      } else {
        expect(await screen.findByText(/track or cancel/)).toBeVisible();
        expect(screen.getByText(/Archive size/)).toHaveTextContent('200 bytes');
        if (row.checksum) {
          expect(screen.getByText(row.checksum)).toBeVisible();
          expect(screen.getByText(/Before trusting your copy/)).toHaveTextContent(
            /server’s copy only/,
          );
        } else {
          expect(screen.getByText(/Keep the original/)).toBeVisible();
          expect(screen.queryByRole('button', { name: /copy sha/i })).toBeNull();
        }
      }
    },
  );

  it('makes the full recorded size and checksum available without a download', async () => {
    const digest = 'a1B2c3D4'.repeat(8);
    const transfer = vi.spyOn(downloads, 'startDownload');
    const { user } = setup([read], [{ ...ready, sizeBytes: 4294967297, checksum: digest }]);
    const details = await screen.findByRole('button', { name: 'Download details' });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    await user.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Archive size/)).toHaveTextContent('4,294,967,297 bytes');
    expect(document.getElementById(details.getAttribute('aria-controls')!)).toContainElement(
      screen.getByText(digest),
    );
    await user.click(screen.getByRole('button', { name: /copy sha-256/i }));
    expect(await navigator.clipboard.readText()).toBe(digest);
    expect(transfer).not.toHaveBeenCalled();
    await user.click(details);
    expect(screen.queryByText(digest)).toBeNull();
    expect(details).not.toHaveAttribute('aria-controls');
  });

  it('keeps a missing handoff distinct from a confirmed failure', async () => {
    const warning =
      'Could not confirm the download started. Check your browser downloads before retrying.';
    vi.spyOn(downloads, 'startDownload').mockRejectedValue(new Error(warning));
    const { user } = setup([read], [ready]);
    await downloadArchive(user);
    expect(await screen.findByText(warning)).toBeVisible();
    expect(screen.queryByText(/could not start|download complete|track or cancel/i)).toBeNull();
  });

  function holdDownload() {
    let finish!: () => void;
    const transfer = vi.spyOn(downloads, 'startDownload').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    return { transfer, options: () => transfer.mock.calls[0]![2]!, finish: () => finish() };
  }

  async function downloadArchive(user: ReturnType<typeof userEvent.setup>) {
    const button = await actions();
    await user.click(button);
    const menu = await activeMenu(button);
    await user.click(menu.getByRole('menuitem', { name: 'Download the archive' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    return button;
  }

  it('shows actual check counts, prevents another transfer, cancels and ignores late progress or handoff', async () => {
    const pending = holdDownload();
    const { user } = setup([read], [ready, archive('two')]);
    const trigger = await downloadArchive(user);
    expect(pending.transfer).toHaveBeenCalledExactlyOnceWith(
      '/servers/srv_a/backups/first/download-grant',
      {},
      expect.objectContaining({ signal: expect.any(AbortSignal), onCheck: expect.any(Function) }),
    );
    expect(await screen.findByText(/Preparing the download/)).toBeVisible();
    expect(screen.queryByText(/bytes checked/)).toBeNull();
    await act(() => pending.options().onCheck?.(0, 200));
    expect(screen.getByText('0 of 200 bytes checked')).toBeVisible();
    expect(screen.getByText(/Checking the archive before download/)).toBeVisible();
    await act(() => pending.options().onCheck?.(150, 200));
    expect(screen.getByText('150 of 200 bytes checked')).toBeVisible();
    const other = await actions('two');
    await user.click(other);
    const menu = await activeMenu(other);
    expect(menu.getByRole('menuitem', { name: /Preparing another download/ })).toHaveAttribute(
      'data-disabled',
    );
    await dismiss(user, other);
    const cancel = screen.getByRole('button', { name: 'Cancel preparation' });
    cancel.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(pending.options().signal?.aborted).toBe(true);
    expect(await screen.findByText(/Preparation cancelled/)).toHaveTextContent(
      /browser’s downloads/,
    );
    await act(() => {
      pending.options().onCheck?.(200, 200);
      pending.finish();
    });
    expect(screen.queryByText(/track or cancel|bytes checked/)).toBeNull();
    expect(pending.transfer).toHaveBeenCalledTimes(1);
    pending.transfer.mockResolvedValueOnce();
    await downloadArchive(user);
    expect(await screen.findByText(/track or cancel/)).toBeVisible();
    expect(pending.transfer).toHaveBeenCalledTimes(2);
  });

  it('keeps missing measurements unknown and never claims that server verification checked a saved file', async () => {
    const pending = holdDownload();
    const { user } = setup([read], [{ ...ready, sizeBytes: null }]);
    await downloadArchive(user);
    await act(() => pending.options().onCheck?.(1024, null));
    expect(screen.getByText('1,024 bytes checked')).toBeVisible();
    await act(() => pending.finish());
    expect(await screen.findByText('No recorded file size')).toBeVisible();
    expect(screen.getByText(/Before trusting your copy/)).toHaveTextContent(
      /SHA-256 with this record/,
    );
    expect(screen.queryByText(/download complete|downloaded successfully/i)).toBeNull();
  });

  it.each(['permission', 'server', 'replacement', 'session', 'unmount'] as const)(
    'aborts the check on %s change without displaying a stale result',
    async (kind) => {
      const pending = holdDownload();
      const { user, update, client, unmount } = setup([read], [ready]);
      await downloadArchive(user);
      expect(pending.options().signal?.aborted).toBe(false);
      await act(() => {
        if (kind === 'unmount') unmount();
        if (kind === 'permission') update([]);
        if (kind === 'session') api.setAccessToken(null);
        if (kind === 'server') update([read], 'srv_b');
        if (kind === 'replacement')
          client.setQueryData(queryKeys.backups.all('srv_a'), {
            data: [{ ...ready, checksum: 'd'.repeat(64) }],
          });
      });
      await waitFor(() => expect(pending.options().signal?.aborted).toBe(true));
      await act(() => {
        pending.options().onCheck?.(151, 200);
        pending.finish();
      });
      expect(screen.queryByText(/track or cancel|bytes checked|Preparation cancelled/)).toBeNull();
      expect(screen.queryByText(ready.checksum)).toBeNull();
    },
  );
  it('explains legacy backups and never offers verification without a usable checksum', async () => {
    const { user, post } = setup(
      [read],
      [
        archive(),
        { ...archive('bad'), checksum: 'no' },
        { ...archive('busy'), status: 'restoring', checksum: ready.checksum },
      ],
    );
    await actions();
    expect(screen.getAllByText(/Verification unavailable/)).toHaveLength(2);
    for (const id of ['first', 'bad', 'busy']) {
      const trigger = await actions(id);
      await user.click(trigger);
      const menu = await activeMenu(trigger);
      const download = menu.getByRole('menuitem', { name: /Download/ });
      expect(download).toBeVisible();
      if (id === 'bad') expect(download).toHaveAttribute('data-disabled');
      expect(menu.queryByRole('menuitem', { name: 'Verify archive' })).toBeNull();
      await dismiss(user, trigger);
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('cancels without losing focus or accepting delayed results, and prevents competing checks', async () => {
    const { user, post } = setup([read], [ready, { ...ready, id: 'two', name: 'Snapshot two' }]);
    let finish!: (value: unknown) => void;
    post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const button = await verify(user);
    const other = await actions('two');
    await user.click(other);
    const menu = await activeMenu(other);
    expect(menu.getByRole('menuitem', { name: 'Verifying another archive…' })).toHaveAttribute(
      'data-disabled',
    );
    await dismiss(user, other);
    const cancel = await screen.findByRole('button', { name: 'Cancel verification' });
    cancel.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/Verification cancelled/)).toBeVisible();
    await waitFor(() => expect(button).toHaveFocus());
    await user.keyboard('{Enter}');
    const reopened = await activeMenu(button);
    expect(reopened.getByRole('menuitem', { name: 'Verify archive' })).toBeVisible();
    await dismiss(user, button);
    expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    finish(report);
    await waitFor(() => expect(screen.queryByText(/entries/)).toBeNull());
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('shows an actionable error and verifies again without blocking restore', async () => {
    const { user, post } = setup([read, restore], [ready]);
    post
      .mockRejectedValueOnce(new Error('The archive checksum does not match.'))
      .mockResolvedValueOnce(report);
    await verify(user);
    expect(await screen.findByText(/Could not verify.*checksum does not match/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled();
    await verify(user);
    await screen.findByText(/1,234 entries/);
    expect(screen.queryByText(/Could not verify/)).toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('invalidates the check on checksum replacement or loss of read access', async () => {
    const { user, post, update, client, get } = setup([read], [ready]);
    post.mockImplementation(() => new Promise(() => {}));
    await verify(user);
    const replacement = { ...ready, checksum: 'a'.repeat(64) };
    get.mockResolvedValue({ data: [replacement] });
    client.setQueryData(queryKeys.backups.all('srv_a'), { data: [replacement] });
    await waitFor(() => expect(post.mock.calls[0]?.[2]?.signal?.aborted).toBe(true));
    await verify(user);
    update([]);
    expect(post.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
    expect(screen.queryByText(/Verifying archive/)).toBeNull();
  });
});
