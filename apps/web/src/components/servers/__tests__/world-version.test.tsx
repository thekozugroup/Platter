import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, type ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api-client';
import { WorldVersionCheck } from '../world-version';

type Props = ComponentProps<typeof WorldVersionCheck>;
const server: Props['server'] = {
  id: 'srv_1',
  updatedAt: '2026-09-21T12:00:00Z',
  containerId: null,
  status: 'offline',
  blueprintKey: 'minecraft-java',
  permissions: ['server.view', 'files.read'],
  variables: { VERSION: '1.20.1' },
};
const report = {
  serverId: server.id,
  checkedAt: server.updatedAt,
  targetVersion: '1.20.1',
  status: 'known',
  dataVersion: 3955,
  version: '1.21.1',
  relation: 'newer',
};
const check = { name: 'Check saved version' };
const trigger = () => screen.getByRole('button', check);

function setup(props: Partial<Props> = {}) {
  const user = userEvent.setup();
  const fallback = createRef<HTMLHeadingElement>();
  const body = (values: Partial<Props>) => (
    <>
      <h2 ref={fallback} tabIndex={-1}>
        Backups
      </h2>
      <WorldVersionCheck fallback={fallback} server={server} restoring={false} {...values} />
    </>
  );
  const view = render(body(props));
  return {
    user,
    change: (patch: Partial<Props>) => view.rerender(body(patch)),
    unmount: view.unmount,
  };
}

afterEach(() => vi.restoreAllMocks());

it('requires a stopped Java server with file and server access, even without backup access', () => {
  const get = vi.spyOn(api, 'get');
  const { change } = setup();
  for (const status of ['offline', 'crashed', 'install_failed'] as const) {
    change({ server: { ...server, status } });
    expect(trigger()).toHaveAccessibleDescription(/primary world/);
  }
  for (const changed of [
    { blueprintKey: 'minecraft-bedrock' },
    { status: 'provisioning' as const },
    { status: 'running' as const },
    { permissions: ['server.view'] as const },
    { permissions: ['files.read'] as const },
  ]) {
    change({
      server: {
        ...server,
        ...changed,
        permissions: [...(changed.permissions ?? server.permissions)],
      },
    });
    expect(screen.queryByRole('button', check)).toBeNull();
  }
  change({ restoring: true });
  expect(screen.queryByRole('button', check)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it('reads once on Enter and warns about a downgrade relative to the configured game, not the new pack', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(report);
  const { user } = setup({ reviewVersion: '1.22' });
  await user.tab();
  await user.keyboard('{Enter}');
  expect(get).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/world-version', {
    cache: 'no-store',
    signal: expect.any(AbortSignal),
  });
  expect(trigger()).toHaveFocus();
  const status = screen.getByRole('status');
  expect(status).toHaveTextContent('Saved version · Minecraft 1.21.1');
  expect(status).toHaveTextContent('Configured game · Minecraft 1.20.1');
  expect(status).toHaveTextContent(/newer.*damage the world.*backup.*selected pack/);
  expect(status.querySelector('time')).toHaveAttribute('datetime', report.checkedAt);
  await user.tab();
  await user.keyboard(' ');
  expect(trigger()).toHaveFocus();
  expect(status).toBeEmptyDOMElement();
});

it.each([
  [{ relation: 'older', version: '1.19' }, /older.*upgrade.*Back up/],
  [{ relation: 'same', version: report.targetVersion }, /versions match.*Mods and settings/],
  [{ status: 'missing' }, /No primary save found/],
  [{ status: 'ambiguous' }, /identify the primary save/],
  [{ status: 'unsupported' }, /no supported Minecraft/],
  [{ status: 'unavailable' }, /Could not read/],
] as const)('distinguishes %j without exposing paths or assuming safety', async (fields, text) => {
  vi.spyOn(api, 'get').mockResolvedValue({ ...report, ...fields, path: '/private/location' });
  const { user } = setup();
  await user.click(trigger());
  const status = screen.getByRole('status');
  expect(status).toHaveTextContent(text);
  expect(status).not.toHaveTextContent(/private|safe to start|1.21.1/);
});

it('keeps a known save visible when LATEST has no release to compare', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ ...report, relation: 'unknown', targetVersion: null });
  const { user } = setup({ server: { ...server, variables: { VERSION: 'LATEST' } } });
  await user.click(trigger());
  expect(screen.getByRole('status')).toHaveTextContent(/1.21.1.*No fixed Minecraft release/);
  expect(screen.getByRole('status')).not.toHaveTextContent(/match|newer|older/);
});

it('never reuses previous, mismatched or malformed reports and suppresses raw service errors', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce(report)
    .mockRejectedValueOnce(
      new ApiError({ status: 409, code: 'conflict', message: '/private/location' }),
    )
    .mockResolvedValueOnce({ ...report, serverId: 'srv_other' })
    .mockResolvedValueOnce({ ...report, targetVersion: '1.19' })
    .mockResolvedValueOnce({ ...report, version: '/private/location' });
  const { user } = setup();
  for (const expected of [/damage/, /busy/, /Refresh/, /Refresh/, /Refresh/]) {
    await user.click(trigger());
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(expected);
    if (get.mock.calls.length > 1) expect(status).not.toHaveTextContent(/1.21.1|private/);
  }
  expect(get).toHaveBeenCalledTimes(5);
});

it('guards repeated submits and cancels a late report without overwriting the next check', async () => {
  let resolve!: (value: unknown) => void;
  const deferred = new Promise<unknown>((complete) => {
    resolve = complete;
  });
  const get = vi
    .spyOn(api, 'get')
    .mockImplementationOnce(() => deferred)
    .mockResolvedValue({ ...report, status: 'missing' });
  const { user } = setup();
  fireEvent.click(trigger());
  fireEvent.click(trigger());
  expect(get).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Cancel version check' }));
  expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(trigger()).toHaveFocus();
  await user.click(trigger());
  await act(async () => resolve(report));
  expect(screen.getByRole('status')).toHaveTextContent('No primary save found');
});

it('clears historical results on scope changes and aborts requests on session loss and unmount', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(report);
  const { user, change, unmount } = setup();
  for (const patch of [
    { backups: [{ status: 'completed' as const, lastRestoredAt: report.checkedAt }] },
    { server: { ...server, id: 'srv_other' } },
    { server: { ...server, updatedAt: '2026-11-21T12:00:00Z' } },
    { reviewVersion: '1.22' },
    { server: { ...server, variables: { VERSION: '1.21.1' } } },
  ]) {
    await user.click(trigger());
    change({ backups: [{ status: 'completed', lastRestoredAt: null }] });
    expect(screen.getByRole('status')).toHaveTextContent(/1.21.1/);
    change(patch);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    change({});
  }
  await user.click(trigger());
  act(() => api.setAccessToken(null));
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  get.mockImplementation(() => new Promise(() => {}));
  for (const drop of [
    () => change({ restoring: true }),
    () => change({ backups: [{ status: 'restoring' }] }),
    () => change({ server: { ...server, permissions: ['server.view'] } }),
    () => api.setAccessToken(null),
    unmount,
  ]) {
    change({});
    fireEvent.click(trigger());
    const signal = get.mock.calls.at(-1)?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    act(drop);
    expect(signal?.aborted).toBe(true);
  }
});

it('returns focus to the heading if a restore removes the focused control', async () => {
  const { user, change } = setup();
  await user.tab();
  expect(trigger()).toHaveFocus();
  change({ restoring: true });
  await waitFor(() => expect(screen.getByRole('heading')).toHaveFocus());
});
