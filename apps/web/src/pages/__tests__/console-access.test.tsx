import { act, render, screen } from '@testing-library/react';
import { it, expect, vi, afterEach } from 'vitest';
import userEvent from '@testing-library/user-event';
import type { ServerDiagnostics } from '@platter/shared';
import { api, ApiError } from '@/lib/api-client';
import { ConsolePage } from '../server/ConsolePage';

const scope = vi.hoisted(() => ({
  server: {
    id: 'srv_1',
    limits: { memoryMb: 4096 },
    name: 'Factory',
    startedAt: '2026-02-03T08:58:00Z',
    containerId: 'example',
    permissions: ['console.read', 'console.write'],
  },
  blueprint: { features: { console: true } },
  status: 'running',
  console: {
    stats: null as null | Record<string, unknown>,
    connectionState: 'open',
    lines: [],
    received: 0,
    canWrite: true,
    historyGap: false,
    sendCommand: vi.fn(),
    clear: vi.fn(),
    dismissNotice: vi.fn(),
  },
}));
vi.mock('../server/ServerLayout', () => ({ useServerScope: () => scope }));
vi.mock('@/components/console/console-view', () => ({ ConsoleView: () => <p>Game output</p> }));

const original = { ...scope.server };
afterEach(() => {
  vi.restoreAllMocks();
  scope.server = { ...original };
  scope.status = 'running';
  scope.console.received = 0;
  scope.console.stats = null;
  scope.console.connectionState = 'open';
  scope.blueprint.features.console = true;
});

it('keeps logs without a command prompt and hides the transcript on loss of access', () => {
  const { rerender } = render(<ConsolePage />);
  expect(screen.getByRole('textbox')).toBeEnabled();
  scope.blueprint.features.console = false;
  rerender(<ConsolePage />);
  expect(screen.getByText('Game output')).toBeVisible();
  expect(screen.getByText(/provides logs only/)).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/ask the owner for the console.write/i)).toBeNull();
  scope.server.permissions = [];
  rerender(<ConsolePage />);
  expect(screen.queryByText('Game output')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check recent logs' })).toBeNull();
  expect(screen.getByText(/need permission to read/)).toBeVisible();
});

const report: ServerDiagnostics = {
  serverId: 'srv_1',
  checkedAt: '2026-02-03T09:00:01Z',
  state: 'available',
  partial: true,
  linesRead: 17,
  container: {
    running: false,
    startedAt: original.startedAt,
    finishedAt: '2026-02-03T09:00:00Z',
    exitCode: 137,
    oomKilled: false,
  },
  findings: [
    {
      code: 'java',
      title: 'Unsupported Java version',
      detail: 'Check the Java version required by the pack.',
      timestamp: '2026-02-03T08:59:59Z',
      stream: 'stderr',
    },
  ],
};
const button = (name: string) => screen.getByRole('button', { name });
const check = () => button('Check recent logs');

it('checks only by request, keeps keyboard focus and treats previous output as a partial sample', async () => {
  const user = userEvent.setup();
  const get = vi.spyOn(api, 'get').mockResolvedValue({ ...report, raw: 'PRIVATE' });
  scope.server.permissions = ['console.read'];
  scope.status = 'crashed';
  const { rerender } = render(<ConsolePage />);
  expect(get).not.toHaveBeenCalled();
  expect(check()).toHaveAccessibleDescription(/current or last stopped/);
  check().focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByText('Unsupported Java version')).toBeVisible();
  expect(get).toHaveBeenCalledWith('/servers/srv_1/diagnostics', {
    signal: expect.any(AbortSignal),
    cache: 'no-store',
    skipAuthRetry: true,
  });
  expect(screen.getByText(/Partial check/)).toHaveTextContent(
    /1 possible issue in 17 recent lines/,
  );
  expect(screen.getByText(/Exit code 137/)).toBeVisible();
  expect(screen.getByText(/Error output/).querySelector('time')).toHaveAttribute(
    'datetime',
    report.findings[0]!.timestamp,
  );
  expect(screen.queryByText(/out-of-memory|PRIVATE/i)).toBeNull();
  scope.console.received += 1000;
  rerender(<ConsolePage />);
  expect(get).toHaveBeenCalledTimes(1);
  expect(button('Check again')).toHaveFocus();
  await user.tab();
  expect(button('Dismiss log check')).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(check()).toHaveFocus();
  expect(screen.queryByText(/Unsupported Java/)).toBeNull();
});

it.each([
  ['empty', /no recent log lines/],
  ['no_container', /No game container/],
  ['unavailable', /Recent logs are unavailable/],
  ['available', /No known log patterns matched 17 recent lines/],
] as const)('distinguishes a sample without findings (%s)', async (state, match) => {
  const user = userEvent.setup();
  const container = state === 'no_container' ? null : { ...report.container!, oomKilled: true };
  vi.spyOn(api, 'get').mockResolvedValue({
    ...report,
    partial: false,
    container,
    state,
    linesRead: state === 'available' ? 17 : 0,
    findings: [],
  });
  render(<ConsolePage />);
  await user.click(check());
  const outcome = await screen.findByText(match);
  expect(outcome).toHaveAttribute('role', 'status');
  if (container) expect(outcome).toHaveTextContent('Docker reported an out-of-memory kill.');
  else expect(outcome).not.toHaveTextContent('Docker');
  expect(screen.queryByText(/safe to start|more memory|restore a backup/i)).toBeNull();
});

it('cancels a pending check and ignores its late response during a fresh check', async () => {
  const user = userEvent.setup();
  let late!: (data: unknown) => void;
  const get = vi
    .spyOn(api, 'get')
    .mockReturnValueOnce(
      new Promise((resolve) => {
        late = resolve;
      }),
    )
    .mockResolvedValue({ ...report, findings: [] });
  render(<ConsolePage />);
  await user.click(check());
  const pending = button('Cancel check');
  expect(pending).toHaveFocus();
  await user.click(pending);
  expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(screen.getByText(/Log check cancelled/)).toBeVisible();
  await user.click(check());
  await screen.findByText(/No known log patterns/);
  await act(async () => late(report));
  expect(screen.queryByText(/Unsupported Java/)).toBeNull();
  expect(get).toHaveBeenCalledTimes(2);
});

it.each([401, 403, 409, 429, 503])(
  'drops old data on %i without an automatic retry or using raw errors',
  async (status) => {
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValueOnce(report)
      .mockRejectedValueOnce(new ApiError({ status, code: 'forbidden', message: 'PRIVATE' }))
      .mockResolvedValueOnce({ ...report, serverId: 'srv_other' });
    const user = userEvent.setup();
    render(<ConsolePage />);
    await user.click(check());
    await screen.findByText(/Unsupported Java/);
    await user.click(button('Check again'));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(get).toHaveBeenCalledTimes(2);
    expect(button('Retry check')).toHaveFocus();
    expect(screen.queryByText(/Unsupported Java|PRIVATE/)).toBeNull();
    await user.click(button('Retry check'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not check/);
    expect(screen.queryByText(/Unsupported Java/)).toBeNull();
  },
);

it.each(['boot', 'container', 'server', 'status', 'permission', 'session'] as const)(
  'discards a completed or pending report on %s change',
  async (kind) => {
    const user = userEvent.setup();
    let session = new AbortController();
    vi.spyOn(api, 'sessionSignal', 'get').mockImplementation(() => session.signal);
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValueOnce(report)
      .mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(<ConsolePage />);
    await user.click(check());
    await screen.findByText(/Unsupported Java/);
    const change = () => {
      if (kind === 'boot') scope.server.startedAt = '2026-02-03T10:00:00Z';
      if (kind === 'container') scope.server.containerId = 'new';
      if (kind === 'server') scope.server.id = 'srv_other';
      if (kind === 'status') scope.status = 'starting';
      if (kind === 'permission') scope.server.permissions = [];
      if (kind === 'session')
        act(() => {
          session.abort();
          session = new AbortController();
        });
      rerender(<ConsolePage />);
    };
    const reset = () => {
      scope.server = { ...original };
      scope.status = 'running';
      rerender(<ConsolePage />);
    };
    change();
    reset();
    expect(screen.queryByText(/Unsupported Java/)).toBeNull();
    await user.click(check());
    change();
    expect(get.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  },
);

it('returns focus from disappearing results on a new boot without taking focus from the console', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'get').mockResolvedValue(report);
  const { rerender } = render(<ConsolePage />);
  await user.click(check());
  const findings = await screen.findByRole('list', { name: 'Possible issues in recent logs' });
  findings.focus();
  scope.server.startedAt = '2026-02-03T10:00:00Z';
  rerender(<ConsolePage />);
  expect(check()).toHaveFocus();
  await user.click(check());
  await screen.findByText(/Unsupported Java/);
  const command = screen.getByRole('textbox');
  command.focus();
  scope.server.startedAt = '2026-02-03T11:00:00Z';
  rerender(<ConsolePage />);
  expect(command).toHaveFocus();
  expect(screen.queryByText(/Unsupported Java/)).toBeNull();
});

it('does not imply a clean sample when every line was skipped or an exit before first boot', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'get')
    .mockResolvedValueOnce({ ...report, findings: [], linesRead: 0 })
    .mockResolvedValueOnce({
      ...report,
      findings: [],
      linesRead: 0,
      partial: false,
      state: 'empty',
      container: {
        running: false,
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        oomKilled: false,
      },
    });
  render(<ConsolePage />);
  await user.click(check());
  expect(await screen.findByText(/Partial check\. No usable lines/)).toBeVisible();
  await user.click(button('Check again'));
  expect(await screen.findByText(/No start time recorded/)).toBeVisible();
  expect(screen.queryByText(/Exit code|Stopped at|No known log patterns/)).toBeNull();
});

it('shows only permitted current readings and distinguishes unavailable usage from zero', () => {
  scope.console.stats = {
    serverId: 'srv_1',
    status: 'running',
    usageAvailable: false,
    cpuPercent: 45,
    memoryBytes: 512,
    memoryLimitBytes: 1024,
    uptimeSeconds: 62,
    playersOnline: 2,
    playersMax: 10,
  };
  const { rerender } = render(<ConsolePage />);
  expect(screen.queryByText('CPU')).toBeNull();
  expect(screen.getByRole('textbox')).toBeEnabled();
  scope.server.permissions = [...scope.server.permissions, 'server.view'];
  rerender(<ConsolePage />);
  expect(screen.getByText('Unavailable')).toBeVisible();
  expect(screen.getByText('Unavailable · 1.0 KB allocated')).toBeVisible();
  expect(screen.getByText('2 / 10')).toBeVisible();
  expect(screen.queryByText('45.0%')).toBeNull();
  scope.console.stats = { ...scope.console.stats, memoryLimitBytes: 0 };
  rerender(<ConsolePage />);
  expect(screen.getByText('Unavailable · 4.0 GB allocated')).toBeVisible();
  scope.console.stats = {
    ...scope.console.stats,
    usageAvailable: true,
    cpuPercent: null,
    memoryLimitBytes: 1024,
  };
  rerender(<ConsolePage />);
  expect(screen.getByText('CPU reading unavailable.')).toBeInTheDocument();
  expect(screen.getByText('Unavailable')).toBeVisible();
  expect(screen.getByText('512 B / 1.0 KB')).toBeVisible();
  expect(screen.queryByText('0%')).toBeNull();
  scope.console.stats = {
    ...scope.console.stats,
    usageAvailable: undefined,
    memoryLimitBytes: 1024,
    cpuPercent: 0,
    memoryBytes: 0,
  };
  rerender(<ConsolePage />);
  expect(screen.getByText('0.0%')).toBeVisible();
  expect(screen.getByText('0 B / 1.0 KB')).toBeVisible();
  scope.console.connectionState = 'reconnecting';
  rerender(<ConsolePage />);
  expect(screen.queryByText('CPU')).toBeNull();
  scope.console.connectionState = 'open';
  scope.server.permissions = ['console.read', 'console.write'];
  rerender(<ConsolePage />);
  expect(screen.queryByText('CPU')).toBeNull();
  expect(screen.getByText('Game output')).toBeVisible();
});
