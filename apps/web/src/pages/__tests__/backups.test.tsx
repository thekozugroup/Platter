import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Backup } from '@platter/shared';
import { api } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';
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
vi.mock('@/components/common/advanced-disclosure', () => ({ AdvancedOnly: () => null }));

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
  return { client, get, post, remove, user, update };
}

afterEach(() => {
  vi.restoreAllMocks();
});
const read = 'backups.read';
const restore = 'backups.restore';
const create = 'backups.create';
const manage = 'backups.delete';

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
