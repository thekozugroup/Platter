import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  createMemoryRouter,
  RouterProvider,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, type FileEntry, type ReadFileResponse } from '@platter/shared';
import { FileEditor } from '@/components/files/file-editor';
import { FilesPage } from '@/pages/server/FilesPage';
import { api, ApiError } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';

const scope = vi.hoisted(() => vi.fn());
vi.mock('@/pages/server/ServerLayout', () => ({ useServerScope: scope, SECTION_HEADING: '' }));
vi.mock('@/components/files/file-browser', () => ({ FileBrowser: () => null }));
vi.mock('@/lib/theme', () => ({ useTheme: () => ({ resolved: 'light' }) }));
vi.mock('@/hooks', () => import('@/hooks/use-files'));
vi.mock('@/components/ui/toast', () => ({ toast: { create: vi.fn() } }));
// Keep CodeMirror's controlled input contract. Query/mutation/navigation are real.
vi.mock('@uiw/react-codemirror', () => ({
  EditorView: { lineWrapping: {}, contentAttributes: { of: () => ({}) } },
  default: ({
    value,
    onChange,
    readOnly,
  }: {
    value: string;
    onChange: (next: string) => void;
    readOnly: boolean;
  }) => (
    <textarea
      aria-label="Contents"
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

const first = 'a'.repeat(64),
  second = 'b'.repeat(64),
  third = 'c'.repeat(64);
function file(changes: Partial<ReadFileResponse> = {}): ReadFileResponse {
  return {
    path: 'server.properties',
    content: 'initial',
    sizeBytes: 7,
    mimeType: 'text/plain',
    editable: true,
    truncated: false,
    sha256: first,
    ...changes,
  };
}
function saved(sha256 = second): FileEntry {
  return {
    path: 'server.properties',
    name: 'server.properties',
    type: 'file',
    sizeBytes: 11,
    mode: '0644',
    modifiedAt: '2026-02-01T00:00:00Z',
    editable: true,
    sha256,
    mimeType: 'text/plain',
  };
}

function setup(data = file(), canWrite = true) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, gcTime: 0 } });
  const user = userEvent.setup();
  const get = vi.spyOn(api, 'get').mockResolvedValue(data);
  const put = vi.spyOn(api, 'put').mockResolvedValue(saved());
  function Route() {
    const { id } = useParams();
    const [params] = useSearchParams();
    const navigate = useNavigate();
    const path = params.get('file');
    return path ? (
      <FileEditor
        serverId={id!}
        path={path}
        canWrite={canWrite}
        onClose={() => void navigate('/' + id)}
      />
    ) : (
      <p>Folder</p>
    );
  }
  const router = createMemoryRouter([{ path: '/:id', element: <Route /> }], {
    initialEntries: ['/A', '/A?file=server.properties'],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, user, get, put, router };
}
const btn = (name: string) => screen.getByRole('button', { name });
const editor = () => screen.findByRole('textbox', { name: 'Contents' });
async function dismissibleDialog() {
  const dialog = await screen.findByRole('alertdialog');
  // The dialog mounts before Ark installs its dismissal layer.
  await waitFor(() => {
    expect(dialog.style.pointerEvents).toBe('auto');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });
  return dialog;
}
const change = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Contents' }), { target: { value } });
const key = queryKeys.files.content('A', 'server.properties');
afterEach(() => {
  vi.restoreAllMocks();
});

describe('File editor revisions', () => {
  it('keeps the opening revision through a background read and confirms before dropping a conflicted draft', async () => {
    const { client, user, get, put } = setup();
    await editor();
    change('my draft');
    get.mockResolvedValue(file({ sha256: second, content: 'external' }));
    await act(async () => {
      await client.invalidateQueries({ queryKey: key });
    });
    expect(await editor()).toHaveValue('my draft');
    put.mockRejectedValueOnce(
      new ApiError({ status: 409, code: 'conflict', message: 'File changed' }),
    );
    await user.click(btn('Save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The file changed on the server.');
    expect(put).toHaveBeenCalledWith('/servers/A/files/content', {
      path: 'server.properties',
      content: 'my draft',
      ifSha256: first,
    });
    expect(await editor()).toHaveValue('my draft');
    expect(btn('Save')).toBeDisabled();
    await user.click(btn('Reload from server'));
    expect(await dismissibleDialog()).toHaveAccessibleName('Reload from server?');
    await user.keyboard('{Escape}');
    expect(await editor()).toHaveValue('my draft');
    await user.click(btn('Reload from server'));
    await user.click(btn('Discard and reload'));
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('external'));
    change('combined');
    await user.click(btn('Save'));
    await waitFor(() =>
      expect(put).toHaveBeenLastCalledWith(
        '/servers/A/files/content',
        expect.objectContaining({ ifSha256: second }),
      ),
    );
  });
  it('keeps newer typing across an in-flight save, serializes shortcuts and advances only after acknowledgement', async () => {
    const { put, client } = setup(file({ content: 'one\r\ntwo\r\n' }));
    let finish!: (entry: FileEntry) => void;
    put.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const area = await editor();
    change('one\nedit\n');
    const save = () => fireEvent.keyDown(area, { key: 's', ctrlKey: true });
    expect(save()).toBe(false);
    save();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith('/servers/A/files/content', {
      path: 'server.properties',
      content: 'one\r\nedit\r\n',
      ifSha256: first,
    });
    change('next change');
    save();
    finish(saved());
    await waitFor(() => expect(btn('Save')).toBeEnabled());
    expect(area).toHaveValue('next change');
    expect(client.getQueryData(key)).toMatchObject({
      content: 'one\r\nedit\r\n',
      sizeBytes: 11,
      editable: true,
      sha256: second,
    });
    put.mockResolvedValue(saved(third));
    fireEvent.keyDown(area, { key: 'S', metaKey: true });
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put).toHaveBeenLastCalledWith('/servers/A/files/content', {
      path: 'server.properties',
      content: 'next change',
      ifSha256: second,
    });
    await waitFor(() => expect(btn('Save')).toBeDisabled());
  });
  it('waits for Save and leave, stays on failure, and guards browser Back within the same route', async () => {
    const { router, user, put } = setup();
    await editor();
    change('keep');
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await act(async () => {
      await router.navigate(-1);
    });
    await screen.findByRole('alertdialog');
    put.mockRejectedValueOnce(
      new ApiError({ status: 409, code: 'invalid_state', message: 'Restore in progress' }),
    );
    await user.click(btn('Save and leave'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
    expect(await editor()).toHaveValue('keep');
    expect(btn('Save')).toBeEnabled();
    await act(async () => {
      await router.navigate(-1);
    });
    await user.click(await screen.findByRole('button', { name: 'Save and leave' }));
    expect(await screen.findByText('Folder')).toBeVisible();
    expect(put).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])(
    'handles Back arriving during a standalone save (success %s)',
    async (success) => {
      const { router, user, put } = setup();
      let finish!: () => void;
      put.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          finish = () =>
            success
              ? resolve(saved())
              : reject(new ApiError({ code: 'not_found', status: 404, message: 'Parent missing' }));
        }),
      );
      await editor();
      change('keep');
      await user.click(btn('Save'));
      await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
      await act(async () => {
        await router.navigate(-1);
      });
      expect(await screen.findByRole('alertdialog')).toHaveTextContent('Wait for');
      finish();
      if (success) {
        expect(await screen.findByText('Folder')).toBeVisible();
      } else {
        expect(await screen.findByRole('alert')).toHaveTextContent('moved or deleted');
        expect(await editor()).toHaveValue('keep');
        expect(btn('Copy draft')).toBeEnabled();
        expect(btn('Save')).toBeDisabled();
      }
    },
  );
  it('cancels the leave request while preserving the pending save across repeated Back and Escape', async () => {
    const { router, user, put } = setup();
    let finish!: (entry: FileEntry) => void;
    put.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const area = await editor();
    change('one');
    await user.click(btn('Close'));
    await user.click(btn('Save and leave'));
    expect(await dismissibleDialog()).toHaveAccessibleName('Saving file…');
    expect(btn('Keep editing')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Discard changes' })).toBeNull();
    await user.keyboard('{Escape}{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => {
        await router.navigate(-1);
      });
      await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    }
    fireEvent.keyDown(area, { key: 's', ctrlKey: true });
    expect(put).toHaveBeenCalledTimes(1);
    finish(saved());
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved.'));
    expect(area).toHaveValue('one');
    change('two');
    await user.click(btn('Save'));
    await waitFor(() =>
      expect(put).toHaveBeenLastCalledWith(
        '/servers/A/files/content',
        expect.objectContaining({ content: 'two', ifSha256: second }),
      ),
    );
  });
  it('ignores the response from a cancelled reload even if the user has resumed typing', async () => {
    const { user, get, put, client } = setup();
    await editor();
    let finish!: (response: ReadFileResponse) => void;
    get.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    change('draft');
    await user.click(btn('Reload from server'));
    await user.click(btn('Discard and reload'));
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleName('Reloading file…');
    await user.click(btn('Keep editing'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    change('newer');
    finish(file({ sha256: third, content: 'late' }));
    await waitFor(() => expect(client.getQueryData(key)).toMatchObject({ sha256: third }));
    expect(await editor()).toHaveValue('newer');
    await user.click(btn('Save'));
    await waitFor(() =>
      expect(put).toHaveBeenLastCalledWith(
        '/servers/A/files/content',
        expect.objectContaining({ content: 'newer', ifSha256: first }),
      ),
    );
  });
  it('retains mixed line endings and never falls back to an unconditional write after a malformed acknowledgement', async () => {
    const { put, user } = setup(file({ content: 'a\r\nb\nc\r' }));
    put.mockResolvedValueOnce({ ...saved(), sha256: undefined });
    const area = await editor();
    change('a\nedit\nc\n');
    await user.click(btn('Save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('no usable revision');
    expect(put).toHaveBeenCalledWith(
      '/servers/A/files/content',
      expect.objectContaining({ content: 'a\r\nedit\nc\r', ifSha256: first }),
    );
    fireEvent.keyDown(area, { key: 's', metaKey: true });
    expect(put).toHaveBeenCalledTimes(1);
    expect(btn('Save')).toBeDisabled();
    expect(btn('Copy draft')).toBeEnabled();
  });
  it('does not carry a same-path draft or digest across servers, or prompt twice on explicit discard', async () => {
    const { router, user, get, put } = setup();
    await editor();
    change('A only');
    get.mockResolvedValue(file({ content: 'B only', sha256: second }));
    await act(async () => {
      await router.navigate('/B?file=server.properties');
    });
    await user.click(btn('Discard changes'));
    expect(await screen.findByDisplayValue('B only')).toBeVisible();
    change('B draft');
    await user.click(btn('Close'));
    await user.click(btn('Discard changes'));
    expect(await screen.findByText('Folder')).toBeVisible();
    expect(put).not.toHaveBeenCalled();
  });
  it('protects a draft when an explicit reload fails or the replacement is not editable', async () => {
    const { user, get } = setup();
    await editor();
    change('keep');
    get
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(file({ truncated: true }));
    for (let i = 0; i < 2; i++) {
      await user.click(btn('Reload from server'));
      await user.click(btn('Discard and reload'));
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reload');
      expect(await editor()).toHaveValue('keep');
    }
  });
  it.each([
    file({ editable: false }),
    file({ sha256: 'bad' }),
    file({ sha256: undefined }),
    file({ truncated: true }),
    file({ sizeBytes: LIMITS.maxFileEditBytes + 1 }),
  ])('does not overwrite an invalid or partial read: %#', async (data) => {
    const { put } = setup(data);
    const area = await editor();
    expect(area).toHaveAttribute('readonly');
    expect(btn('Save')).toBeDisabled();
    fireEvent.keyDown(area, { key: 's', ctrlKey: true });
    expect(put).not.toHaveBeenCalled();
  });
  it('uses the UTF-8 byte limit and offers copying without attempting a write', async () => {
    const { put } = setup();
    await editor();
    change('界'.repeat(Math.ceil(LIMITS.maxFileEditBytes / 3)));
    expect(btn('Save')).toBeDisabled();
    expect(btn('Copy draft')).toBeEnabled();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('Files generated by the blueprint', () => {
  const path = 'config/server-settings.json';
  const warning = /replaces this file on every start/;

  function open({
    template = path,
    overwrite = true,
    permissions = ['files.read', 'files.write', 'server.update'],
    status = 'offline',
    blueprint = 'factorio',
  } = {}) {
    const user = userEvent.setup();
    const get = vi.spyOn(api, 'get').mockResolvedValue(file({ path }));
    const put = vi.spyOn(api, 'put').mockResolvedValue({ ...saved(), path });
    scope.mockReturnValue({
      server: { id: 'A', blueprintKey: 'factorio', status, permissions },
      blueprint: { key: blueprint, files: [{ path: template, overwrite }] },
    });
    const router = createMemoryRouter(
      [
        { path: '/servers/A/files', element: <FilesPage /> },
        { path: '/servers/A/settings', element: <p>Server settings</p> },
      ],
      { initialEntries: ['/servers/A/files?file=' + encodeURIComponent(path)] },
    );
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return { user, get, put };
  }

  it('warns before editing and leaving, guards the draft and keeps the revision check', async () => {
    const { user, get, put } = open();
    await editor();
    expect(screen.getByRole('note')).toHaveTextContent(warning);
    expect(btn('Save')).toHaveAccessibleDescription(warning);
    expect(screen.queryByText(/after a restart/)).toBeNull();
    change('temporary edit');
    expect(btn('Save')).toHaveAccessibleDescription(/Unsaved changes.*replaces/);
    const link = screen.getByRole('link', { name: 'Open Settings' });
    expect(link).toHaveAttribute('href', '/servers/A/settings');
    await user.click(link);
    expect(await dismissibleDialog()).toHaveAccessibleDescription(warning);
    await user.keyboard('{Escape}');
    expect(await editor()).toHaveValue('temporary edit');
    expect(put).not.toHaveBeenCalled();
    await user.click(btn('Save'));
    await waitFor(() => expect(btn('Save')).toHaveAccessibleDescription(/Saved.*replaces/));
    expect(put).toHaveBeenCalledWith('/servers/A/files/content', {
      path,
      content: 'temporary edit',
      ifSha256: first,
    });
    expect(get).toHaveBeenCalledOnce();
    await user.click(link);
    expect(await screen.findByText('Server settings')).toBeVisible();
  });

  it.each([
    { permissions: ['files.read'] },
    { permissions: ['files.read', 'files.write'] },
    { status: 'suspended' },
  ])('keeps the warning without advertising unavailable controls for %o', async (options) => {
    const { put } = open({ ...options, template: 'config//server-settings.json' });
    await editor();
    expect(screen.getByRole('note')).toHaveTextContent(warning);
    expect(screen.queryByRole('link')).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    { template: 'other/server-settings.json' },
    { template: path + '.bak' },
    { template: 'config/Server-settings.json' },
    { overwrite: false },
    { blueprint: 'previous-server' },
  ])(
    'does not claim an unrelated or operator-owned file will be overwritten for %o',
    async (options) => {
      open(options);
      await editor();
      expect(screen.queryByRole('note')).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
    },
  );
});
