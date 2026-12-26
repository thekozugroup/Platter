import { QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { SCHEDULE_RUN_REASONS, type Schedule } from '@platter/shared';
import { MemoryRouter } from 'react-router';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient } from '@/lib/query';
import { queryKeys } from '@/lib/query';
import { toast } from '@/components/ui/toast';
import { scheduleRefreshDelay, useSchedules } from '@/hooks/use-schedules';
import { SchedulesPage } from '@/pages/server/SchedulesPage';

const scope = vi.hoisted(() => ({
  blueprint: { features: { console: true } },
  server: { id: 'srv_a', permissions: [] as string[] },
}));
vi.mock('@/pages/server/ServerLayout', () => ({
  SECTION_HEADING: '',
  useServerScope: () => scope,
}));
vi.mock('@/hooks', () => import('@/hooks/use-schedules'));
vi.mock('@/components/ui/toast', () => ({ toast: { create: vi.fn() } }));
vi.mock('@/components/common/advanced-disclosure', () => ({ AdvancedOnly: () => null }));
vi.mock('@/lib/advanced-mode', () => ({ useAdvancedMode: () => ({ advanced: false }) }));

const read = 'schedules.read',
  write = 'schedules.write';
const grants = [read, write, 'power.restart', 'backups.create'];
const revision = 'c'.repeat(64);
const condition = { headers: { 'X-Platter-Schedule-Revision': revision } };
const moment = '2026-03-08T07:00:00.000Z';
function job(patch: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch_1',
    revision,
    serverId: 'srv_a',
    name: 'Nightly restart',
    cron: '0 4 * * *',
    timezone: 'America/New_York',
    action: 'restart',
    payload: null,
    enabled: true,
    onlyWhenOnline: true,
    lastRunAt: moment,
    lastRunStatus: 'success',
    lastRunError: null,
    nextRunAt: '2030-03-12T08:00:00.000Z',
    createdAt: moment,
    ...patch,
  };
}
function setup(rows = [job()], access = grants) {
  const client = createQueryClient(),
    user = userEvent.setup();
  const get = vi.spyOn(api, 'get').mockResolvedValue({ data: rows });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true });
  const patch = vi.spyOn(api, 'patch').mockResolvedValue(job());
  const remove = vi.spyOn(api, 'delete').mockResolvedValue({ ok: true });
  scope.server = { id: 'srv_a', permissions: access };
  const view = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SchedulesPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const rendered = render(view());
  const update = (permissions: string[], id = 'srv_a') => {
    scope.server = { id, permissions };
    rendered.rerender(view());
  };
  return { client, user, get, post, patch, remove, update };
}
const actions = () =>
  screen.findByRole('button', { name: 'Actions for Nightly restart' }, { timeout: 5000 });
const refresh = () => screen.getByRole('button', { name: 'Refresh' });
afterEach(() => {
  scope.blueprint.features.console = true;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('wakes near the first due job and avoids idle, paused, overdue and distant timer loops', () => {
  const now = Date.now();
  const soon = job({ nextRunAt: new Date(now + 5000).toISOString() });
  const paused = job({ enabled: false, nextRunAt: null });
  expect(scheduleRefreshDelay([paused], now)).toBe(false);
  expect(scheduleRefreshDelay([soon], now, 'invalid')).toBe(6000);
  expect(scheduleRefreshDelay([soon], now, new Date(now + 120_000).toISOString())).toBe(30000);
  expect(scheduleRefreshDelay([], now)).toBe(false);
  expect(scheduleRefreshDelay([job({ nextRunAt: moment }), soon], now)).toBe(6000);
  expect(scheduleRefreshDelay([job({ nextRunAt: new Date(now - 1).toISOString() })], now)).toBe(
    30000,
  );
  expect(scheduleRefreshDelay([job({ nextRunAt: '2050-01-01T00:00:00Z' })], now)).toBe(2147483647);
  expect(scheduleRefreshDelay([{ ...paused, lastRunStatus: 'running' }], now)).toBe(3000);
});

it.each([0, -120_000, 120_000])(
  'uses one timer for due, running and paused jobs at a server offset of %i ms',
  async (offset) => {
    vi.useFakeTimers();
    const client = createQueryClient();
    const serverNow = Date.now() + offset;
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValueOnce({
        ...(offset === 0 ? {} : { serverTime: new Date(serverNow).toISOString() }),
        data: [job({ nextRunAt: new Date(serverNow + 4000).toISOString() })],
      })
      .mockResolvedValueOnce({
        data: [job({ lastRunStatus: 'running', enabled: false, nextRunAt: null })],
      })
      .mockResolvedValue({
        data: [job({ lastRunStatus: 'success', enabled: false, nextRunAt: null })],
      });
    const { unmount } = renderHook(() => useSchedules('srv_a'), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    const step = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    await step(4999);
    expect(get).toHaveBeenCalledTimes(1);
    await step(2);
    expect(get).toHaveBeenCalledTimes(2);
    await step(3000);
    expect(get).toHaveBeenCalledTimes(3);
    await step(90000);
    expect(get).toHaveBeenCalledTimes(3);
    unmount();
  },
);
it('treats 202 as accepted, blocks duplicate submissions until the first read, then follows the terminal status', async () => {
  const { user, get, post } = setup();
  const trigger = await actions();
  expect(screen.getByText('Run completed')).toBeVisible();
  let accept!: (v: unknown) => void, reply!: (v: unknown) => void;
  post.mockReturnValueOnce(
    new Promise((done) => {
      accept = done;
    }),
  );
  get.mockReturnValueOnce(
    new Promise((done) => {
      reply = done;
    }),
  );
  await user.click(trigger);
  const run = await screen.findByRole('menuitem', { name: 'Run it now' });
  fireEvent.click(run);
  fireEvent.click(run);
  await waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(post).toHaveBeenCalledWith('/servers/srv_a/schedules/sch_1/run', undefined, condition);
  expect(await screen.findByText('Starting…')).toBeVisible();
  expect(screen.queryByText('Run completed')).toBeNull();
  accept({ ok: true });
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  expect(await screen.findByText('Running')).toBeVisible();
  expect(toast.create).not.toHaveBeenCalled();
  await user.click(trigger);
  const active = await screen.findByRole('menuitem', { name: 'Running' });
  expect(active).toHaveAttribute('data-disabled');
  fireEvent.click(active);
  expect(post).toHaveBeenCalledOnce();
  await user.keyboard('{Escape}');
  reply({ data: [job({ lastRunStatus: 'running' })] });
  expect(await screen.findByText(/Pausing only/)).toBeVisible();
  get.mockResolvedValue({
    data: [job({ lastRunStatus: 'skipped', lastRunError: 'The server was offline.' })],
  });
  await user.click(refresh());
  expect(await screen.findByText('Skipped')).toBeVisible();
  expect(screen.getByText('The server was offline.')).toBeVisible();
  expect(screen.queryByText('Running')).toBeNull();
});
it('keeps access and action permissions separate, hides cached rows and aborts stale requests', async () => {
  const { user, get, post, update } = setup([job()], []);
  expect(get).not.toHaveBeenCalled();
  update([read]);
  expect(await screen.findByText('Run completed')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'New schedule' })).toBeNull();
  update([read, write]);
  const trigger = await actions();
  await waitFor(() => expect(trigger).toBeEnabled());
  await user.click(trigger);
  expect(await screen.findByRole('menuitem', { name: 'Delete schedule' })).toBeVisible();
  expect(screen.queryByRole('menuitem', { name: 'Run it now' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
  get.mockReturnValue(new Promise(() => {}));
  update(grants, 'srv_b');
  await waitFor(() =>
    expect(get).toHaveBeenCalledWith('/servers/srv_b/schedules', {
      signal: expect.any(AbortSignal),
    }),
  );
  expect(screen.queryByText('Run completed')).toBeNull();
  const signal = get.mock.calls.at(-1)?.[1]?.signal;
  update([]);
  await waitFor(() => expect(signal?.aborted).toBe(true));
  expect(post).not.toHaveBeenCalled();
});
it('preserves the last known status on transient failure but masks denied rows and private errors', async () => {
  const { get, user } = setup([
    job({ lastRunStatus: 'failed', lastRunError: 'SECRET engine output' }),
  ]);
  const trigger = await actions();
  expect(screen.getByText('Failed')).toBeVisible();
  expect(screen.queryByText(/SECRET/)).toBeNull();
  get.mockRejectedValueOnce(new Error('SECRET'));
  await user.click(refresh());
  expect(await screen.findByRole('alert')).toHaveTextContent('last known results');
  expect(trigger).toBeDisabled();
  expect(screen.queryByText(/SECRET/)).toBeNull();
  get.mockRejectedValueOnce(new ApiError({ status: 403, code: 'forbidden', message: 'SECRET' }));
  await user.click(refresh());
  await waitFor(() => expect(screen.queryByText('Failed')).toBeNull());
  expect(screen.queryByText(/SECRET/)).toBeNull();
  await user.click(refresh());
  expect(await screen.findByText('Failed')).toBeVisible();
});
it('allows future runs to pause and explains editing or deleting during a run', async () => {
  const { user, patch, get, remove, client } = setup([job({ lastRunStatus: 'running' })]);
  const trigger = await actions();
  const row = trigger.closest('li')!;
  const control = within(row).getByLabelText('Pause Nightly restart');
  get.mockResolvedValue({
    data: [job({ lastRunStatus: 'running', enabled: false, nextRunAt: null })],
  });
  await user.click(control);
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith(
      '/servers/srv_a/schedules/sch_1',
      { enabled: false },
      condition,
    ),
  );
  expect(await screen.findByText('Future runs paused')).toBeVisible();
  await user.click(trigger);
  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('The current run will continue');
  expect(within(dialog).getByRole('checkbox', { name: 'Enabled' })).not.toBeChecked();
  expect(
    within(dialog).getByRole('checkbox', { name: 'Skip when the server is offline' }),
  ).toBeChecked();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await user.click(trigger);
  await user.click(await screen.findByRole('menuitem', { name: 'Delete schedule' }));
  expect(await screen.findByRole('alertdialog')).toHaveTextContent(
    'already in progress will continue',
  );
  // jsdom has no measured tab order. Ark may focus the dialog container.
  const cancel = screen.getByRole('button', { name: 'Keep it' });
  expect(cancel).toBeEnabled();
  const dialogRoot = screen.getByRole('alertdialog');
  await waitFor(() => expect([cancel, dialogRoot]).toContain(document.activeElement));
  expect(screen.getByRole('region', { name: 'Deletion details' })).toHaveAttribute('tabindex', '0');
  get.mockResolvedValue({ data: [job({ name: 'Changed remotely' })] });
  await act(() => client.invalidateQueries());
  const confirmation = screen.getByRole('button', { name: 'Delete schedule' });
  await waitFor(() => expect(confirmation).toBeDisabled());
  await user.click(confirmation);
  expect(remove).not.toHaveBeenCalled();
});
it('shows local dates, previews named timezone rules and returns keyboard focus after cancel', async () => {
  const { user, post } = setup([job({ timezone: 'UTC' })]);
  const trigger = await actions();
  expect(trigger.closest('li')?.querySelector('time')).toHaveAttribute(
    'datetime',
    '2030-03-12T08:00:00.000Z',
  );
  const create = screen.getByRole('button', { name: 'New schedule' });
  await user.click(create);
  const input = screen.getByLabelText(/Name/);
  expect(input).toHaveFocus();
  expect(screen.getByText(/Clock changes can shift/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Edit the timing' }));
  await waitFor(() => expect(screen.getByLabelText('Cron expression')).toHaveFocus());
  expect(screen.getByRole('option', { name: 'UTC' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() =>
    expect(
      create.isConnected ? create : screen.getByRole('button', { name: 'New schedule' }),
    ).toHaveFocus(),
  );
  expect(post).not.toHaveBeenCalled();
});

it('offers a stopped backup for a confirmed concurrent save without exposing diagnostics', async () => {
  const failed = { action: 'backup', lastRunStatus: 'failed' } as const;
  setup(
    [
      job({ ...failed, lastRunError: SCHEDULE_RUN_REASONS.backupChanged }),
      job({
        ...failed,
        id: 'sch_other',
        lastRunError: SCHEDULE_RUN_REASONS.backupChanged + ' PRIVATE',
      }),
    ],
    [read],
  );
  expect(
    await screen.findByText(
      'Files changed during the backup. Stop the server before trying again.',
    ),
  ).toBeVisible();
  expect(
    screen.getByText('Check backup storage and recent backups before retrying.'),
  ).toBeVisible();
  expect(screen.queryByText(/PRIVATE/)).toBeNull();
});

it('shows command acceptance, backup completion and a safe interruption message separately', async () => {
  setup(
    [
      job({ action: 'command', payload: 'save-all' }),
      job({ id: 'sch_2', name: 'Snapshot', action: 'backup' }),
      job({
        id: 'sch_3',
        name: 'Recovery',
        lastRunStatus: 'failed',
        lastRunError:
          'Run interrupted by a restart. The outcome is unknown. Check the server before retrying.',
      }),
    ],
    [read],
  );
  expect(await screen.findByText('Command sent')).toBeVisible();
  expect(screen.getByText('Backup complete')).toBeVisible();
  expect(screen.getByText('Outcome unknown')).toBeVisible();
  expect(screen.queryByText('Run completed')).toBeNull();
});
it('allows permitted creation without fetching or exposing a schedule list', async () => {
  const { get, post, user } = setup([job()], [write, 'backups.create']);
  post.mockResolvedValueOnce(job({ action: 'backup', name: 'Daily' }));
  await user.click(screen.getByRole('button', { name: 'New schedule' }));
  expect(screen.queryByRole('button', { name: /Nightly restart/ })).toBeNull();
  await user.type(screen.getByLabelText(/Name/), 'Daily');
  const skip = screen.getByRole('checkbox', { name: 'Skip when the server is offline' });
  const enabled = screen.getByRole('checkbox', { name: 'Enabled' });
  expect(skip).toBeChecked();
  expect(enabled).toBeChecked();
  expect(skip).toHaveAccessibleDescription('Turn this off to back up a stopped server.');
  expect(screen.queryByLabelText('Cron expression')).toBeNull();
  skip.focus();
  await user.keyboard(' ');
  await user.tab();
  expect(enabled).toHaveFocus();
  await user.keyboard(' ');
  expect(skip).not.toBeChecked();
  expect(enabled).not.toBeChecked();
  expect(enabled).toHaveAccessibleDescription('Paused. Manual runs are still allowed.');
  await user.click(screen.getByRole('button', { name: 'Create schedule' }));
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/servers/srv_a/schedules',
      expect.objectContaining({
        name: 'Daily',
        action: 'backup',
        enabled: false,
        onlyWhenOnline: false,
      }),
    ),
  );
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Create schedule' })).toBeNull());
  expect(screen.getByRole('button', { name: 'New schedule' })).toHaveFocus();
  expect(screen.queryByText('Backup complete')).toBeNull();
  expect(get).not.toHaveBeenCalled();
});
it('handles a rejected manual run without displaying raw runtime details or a success toast', async () => {
  const { user, post, get } = setup([
    job({ revision: undefined, lastRunStatus: null, lastRunAt: null }),
  ]);
  post.mockRejectedValueOnce(new ApiError({ status: 409, code: 'conflict', message: 'SECRET' }));
  await user.click(await actions());
  await user.click(await screen.findByRole('menuitem', { name: 'Run it now' }));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(toast.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', description: expect.stringContaining('Refresh') }),
    ),
  );
  expect(JSON.stringify(vi.mocked(toast.create).mock.calls)).not.toContain('SECRET');
  expect(post).toHaveBeenCalledWith('/servers/srv_a/schedules/sch_1/run', undefined, undefined);
  expect(screen.queryByText('Running')).toBeNull();
});

it('allows a saved last-day cron to survive an edit, rejects overlong paste and sends the displayed revision', async () => {
  const cron = '0 0 L * *';
  const { user, patch } = setup([job({ cron })]);
  await user.click(await actions());
  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(await dialog.findByText(/preserve the saved timing/)).toBeVisible();
  const save = dialog.getByRole('button', { name: 'Save changes' });
  expect(save).toBeEnabled();
  await user.click(dialog.getByRole('button', { name: 'Edit the timing' }));
  const field = dialog.getByLabelText('Cron expression');
  fireEvent.change(field, { target: { value: '0 '.repeat(61) } });
  expect(dialog.getByText(/at most 120/)).toBeVisible();
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: '0 1 L * *' } });
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: cron } });
  fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'Monthly' } });
  await user.click(save);
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith(
      '/servers/srv_a/schedules/sch_1',
      expect.objectContaining({ name: 'Monthly', cron }),
      condition,
    ),
  );
});
it('refuses a second delete after a revision conflict and refreshes the list', async () => {
  const { user, get, remove } = setup();
  await user.click(await actions());
  await user.click(await screen.findByRole('menuitem', { name: 'Delete schedule' }));
  const confirm = within(await screen.findByRole('alertdialog')).getByRole('button', {
    name: 'Delete schedule',
  });
  get.mockResolvedValueOnce({ data: [job({ revision: 'd'.repeat(64) })] });
  remove.mockRejectedValueOnce(
    new ApiError({
      status: 409,
      code: 'conflict',
      message: 'This schedule changed. Refresh it before trying again.',
    }),
  );
  await user.click(confirm);
  await waitFor(() =>
    expect(remove).toHaveBeenCalledWith('/servers/srv_a/schedules/sch_1', condition),
  );
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByText(/Close this dialog and refresh/)).toHaveFocus());
  await user.click(confirm);
  expect(remove).toHaveBeenCalledOnce();
});

it('omits the offline rule for Start even when the timing editor is open', async () => {
  const { user } = setup([job()], [read, write, 'power.start']);
  await actions();
  await user.click(screen.getByRole('button', { name: 'New schedule' }));
  expect(screen.getByRole('checkbox', { name: 'Enabled' })).toBeChecked();
  expect(screen.queryByRole('checkbox', { name: /Skip when/ })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Edit the timing' }));
  expect(screen.queryByRole('checkbox', { name: /Skip when/ })).toBeNull();
});

it('brings a conflicting edit back to its warning while retaining the draft', async () => {
  const { user, get, patch } = setup();
  await user.click(await actions());
  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
  const dialog = within(await screen.findByRole('dialog'));
  const name = dialog.getByLabelText('Name');
  fireEvent.change(name, { target: { value: 'Keep this draft' } });
  get.mockResolvedValueOnce({ data: [job({ revision: 'd'.repeat(64) })] });
  patch.mockRejectedValueOnce(
    new ApiError({
      status: 409,
      code: 'conflict',
      message: 'This schedule changed. Refresh it before trying again.',
    }),
  );
  const save = dialog.getByRole('button', { name: 'Save changes' });
  await user.click(save);
  await waitFor(() => expect(dialog.getByText(/Close this dialog and refresh/)).toHaveFocus());
  expect(save).toBeDisabled();
  expect(name).toHaveValue('Keep this draft');
  expect(patch).toHaveBeenCalledOnce();
});

it('confirms the uncertain run first, returns focus on Escape and submits the exact display once', async () => {
  const { user, post, get } = setup([job({ lastRunStatus: 'unknown', lastRunError: 'SECRET' })]);
  expect(await screen.findByText('Outcome unknown')).toBeVisible();
  expect(screen.getByText(/another restart will disconnect/i)).toBeVisible();
  expect(screen.queryByText(/SECRET/)).toBeNull();
  const trigger = await actions();
  const open = async () => {
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Run it now' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Restart again?' });
    // Ark uses the dialog as a fallback in jsdom without layout.
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect([cancel, dialog]).toContain(document.activeElement));
    expect(dialog).toHaveAccessibleDescription(/outcome unknown/i);
    return within(dialog);
  };
  await open();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
  const dialog = await open();
  expect(post).not.toHaveBeenCalled();
  get.mockResolvedValue({ data: [job({ lastRunStatus: 'running' })] });
  const confirm = dialog.getByRole('button', { name: 'Restart again' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(await screen.findByText('Running')).toBeVisible();
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith(
    '/servers/srv_a/schedules/sch_1/run',
    { confirmUnknownAt: moment },
    condition,
  );
});

it('rejects an open confirmation after a new uncertain occurrence or permission change', async () => {
  const { user, client, update, post } = setup([
    job({ lastRunStatus: 'unknown', action: 'backup' }),
  ]);
  await user.click(await actions());
  await user.click(await screen.findByRole('menuitem', { name: 'Run it now' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  expect(dialog.getByText(/Check Backups for an archive/)).toBeVisible();
  const confirm = dialog.getByRole('button', { name: 'Back up again' });
  act(() =>
    client.setQueryData(queryKeys.schedules.all('srv_a'), {
      data: [
        job({ action: 'backup', lastRunStatus: 'unknown', lastRunAt: new Date(0).toISOString() }),
      ],
    }),
  );
  await waitFor(() => expect(confirm).toBeDisabled());
  expect(dialog.getByText(/result changed/)).toHaveFocus();
  fireEvent.click(confirm);
  update([read]);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(post).not.toHaveBeenCalled();
});

it('requires explicit confirmation for a legacy interrupted command without a timestamp', async () => {
  const { user, post } = setup(
    [
      job({
        action: 'command',
        payload: 'say test',
        lastRunAt: null,
        lastRunStatus: 'failed',
        lastRunError: 'The run ended without a confirmed result. Check the server before retrying.',
      }),
    ],
    [...grants, 'console.write'],
  );
  expect(await screen.findByText('Outcome unknown')).toBeVisible();
  await user.click(await actions());
  await user.click(await screen.findByRole('menuitem', { name: 'Run it now' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  expect(dialog.getByText(/command may have run/)).toBeVisible();
  await user.click(dialog.getByRole('button', { name: 'Send again' }));
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/servers/srv_a/schedules/sch_1/run',
      { confirmUnknownAt: null },
      condition,
    ),
  );
});

it('removes cached command text from the list and dialog as soon as console permission is lost', async () => {
  const row = job({
    action: 'command',
    payload: 'say hidden-test',
    lastRunStatus: 'unknown',
    lastRunError: 'private-error',
  });
  const { user, update, post } = setup([row], [read, 'console.write']);
  expect(await screen.findByText('say hidden-test')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
  update([...grants, 'console.write']);
  const trigger = await actions();
  await waitFor(() => expect(trigger).toBeEnabled());
  await user.click(trigger);
  await user.click(await screen.findByRole('menuitem', { name: 'Run it now' }));
  expect(await screen.findByRole('alertdialog')).toBeVisible();
  update(grants);
  expect(screen.queryByText(/hidden-test|private-error/)).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  const restricted = await actions();
  await waitFor(() => expect(restricted).toBeEnabled());
  await user.click(restricted);
  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
  expect(await screen.findByRole('dialog')).not.toHaveTextContent(/hidden-test/);
  expect(screen.queryByDisplayValue('say hidden-test')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('can pause but never run or resume legacy commands on images that only provide logs', async () => {
  scope.blueprint.features.console = false;
  const command = job({ action: 'command', payload: 'save-off' });
  const { user, patch, get, post } = setup([command], [...grants, 'console.write']);
  const trigger = await actions();
  expect(screen.getByText(/cannot run scheduled commands/)).toBeVisible();
  expect(screen.queryByText(/Next run/)).toBeNull();
  get.mockResolvedValue({ data: [{ ...command, enabled: false, nextRunAt: null }] });
  await user.click(screen.getByLabelText('Pause Nightly restart'));
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith(
      '/servers/srv_a/schedules/sch_1',
      { enabled: false },
      condition,
    ),
  );
  expect(await screen.findByText('Paused')).toBeVisible();
  expect(screen.queryByLabelText('Resume Nightly restart')).toBeNull();
  await user.click(trigger);
  expect(await screen.findByRole('menuitem', { name: /Delete/ })).toBeVisible();
  expect(screen.queryByRole('menuitem', { name: 'Run it now' })).toBeNull();
  expect(post).not.toHaveBeenCalled();
});
it('removes the command-only creation option as soon as blueprint capability resolves', async () => {
  const access = [read, write, 'console.write'];
  const { update } = setup([], access);
  expect(await screen.findByRole('button', { name: 'New schedule' })).toBeVisible();
  scope.blueprint.features.console = false;
  update(access);
  expect(screen.queryByRole('button', { name: 'New schedule' })).toBeNull();
  expect(await screen.findByText('Schedule a restart or a backup.')).toBeVisible();
});
