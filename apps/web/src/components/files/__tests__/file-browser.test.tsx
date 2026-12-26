import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry, ListFilesResponse } from '@platter/shared';
import { FileBrowser, type FileBrowserProps } from '@/components/files/file-browser';
import { api, ApiError, type RequestOptions } from '@/lib/api-client';
import { createQueryClient, queryKeys } from '@/lib/query';

const props: FileBrowserProps = {
  serverId: 'srv_1',
  serverName: 'Alpine',
  path: 'world',
  onNavigate: vi.fn(),
  onOpenFile: vi.fn(),
  canWrite: true,
  canDelete: true,
};
function row(name: string): FileEntry {
  return {
    name,
    path: `world/${name}`,
    type: 'file',
    sizeBytes: 3000,
    modifiedAt: '2026-01-01T00:00:00Z',
    mode: '0644',
    editable: true,
    mimeType: 'text/plain',
  };
}
function listing(names: string[], total = names.length, offset = 0): ListFilesResponse {
  return { path: 'world', parent: '', entries: names.map(row), offset, total, limit: 100 };
}

function setup(
  resolve: (options: RequestOptions) => ListFilesResponse | Promise<ListFilesResponse>,
  wide = false,
) {
  const media = window.matchMedia('');
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...media,
    matches: wide && query.includes('768px'),
  }));
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const get = vi
    .spyOn(api, 'get')
    .mockImplementation(async (_path, options) => resolve(options ?? {}));
  const post = vi.spyOn(api, 'post').mockResolvedValue({ deleted: ['world/last.txt'] });
  const draw = (next: Partial<FileBrowserProps> = {}) => (
    <QueryClientProvider client={client}>
      <FileBrowser {...props} {...next} />
    </QueryClientProvider>
  );
  const result = render(draw());
  return {
    ...result,
    update: (next: Partial<FileBrowserProps>) => result.rerender(draw(next)),
    client,
    get,
    post,
    user: userEvent.setup(),
  };
}
const pages = () => within(screen.getByRole('navigation', { name: 'File pages above results' }));
const nextPage = () => pages().getByRole('button', { name: 'Next page' });
const search = () => screen.getByRole('searchbox', { name: 'Search this folder' });
const selected = () => screen.queryByRole('group', { name: 'Actions for the selected files' });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Folder pages', () => {
  it('keeps server order, resets on sort and never selects more than the visible page', async () => {
    const { user, get } = setup(
      ({ query }) =>
        query?.offset ? listing(['last.txt'], 101, 100) : listing(['z.txt', 'a.txt'], 101),
      true,
    );
    expect(await screen.findByText('z.txt')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith(
      '/servers/srv_1/files',
      expect.objectContaining({
        query: { path: 'world', offset: 0, limit: 100, sort: 'name', direction: 'asc' },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('z.txt');
    await user.click(screen.getByRole('checkbox', { name: 'Select all items on this page' }));
    expect(selected()).toHaveTextContent('2 items selected');
    await user.click(nextPage());
    expect(await screen.findByText('last.txt')).toBeInTheDocument();
    expect(selected()).toBeNull();
    expect(screen.getByText('101–101 of 101 items')).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Size' }));
    expect(await screen.findByText('a.txt')).toBeInTheDocument();
    expect(get.mock.calls.at(-1)?.[1]?.query).toMatchObject({
      sort: 'size',
      direction: 'desc',
      offset: 0,
    });
    expect(screen.getByRole('columnheader', { name: 'Size' })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });

  it('debounces a folder-wide search, cancels superseded requests and recovers from no matches', async () => {
    let pending: AbortSignal | null | undefined;
    const { user, get } = setup(({ query, signal }) => {
      if (query?.search === 'old') {
        pending = signal;
        return new Promise<ListFilesResponse>(() => {});
      }
      return query?.search ? listing([]) : listing(['alpha.txt'], 450000);
    });
    await screen.findByText('alpha.txt');
    expect(search()).toHaveAttribute('maxlength', '128');
    await user.type(search(), 'old');
    expect(screen.queryByText('alpha.txt')).toBeNull();
    await waitFor(() => expect(pending).toBeDefined());
    await user.type(search(), 'er');
    expect(pending?.aborted).toBe(true);
    expect(await screen.findByText('Nothing matches this search')).toBeInTheDocument();
    expect(get.mock.calls.map(([, opt]) => opt?.query?.search)).toEqual([
      undefined,
      'old',
      'older',
    ]);
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search()).toHaveFocus();
    await screen.findByText('alpha.txt');
  });

  it('supports direct page jumps on phones and resets state for a new path and server', async () => {
    const { user, get, update } = setup(({ query }) =>
      listing(['x.txt'], 800000, Number(query?.offset)),
    );
    await screen.findByText('x.txt');
    expect(screen.queryByRole('table')).toBeNull();
    const page = pages().getByRole('spinbutton', { name: 'Page' });
    await user.clear(page);
    await user.type(page, '7531{Enter}');
    await waitFor(() => expect(get.mock.calls.at(-1)?.[1]?.query?.offset).toBe(753000));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort files' }), 'modified-desc');
    await waitFor(() =>
      expect(get.mock.calls.at(-1)?.[1]?.query).toMatchObject({
        sort: 'modified',
        direction: 'desc',
        offset: 0,
      }),
    );
    await user.click(await screen.findByRole('checkbox', { name: 'Select x.txt' }));
    expect(selected()).not.toBeNull();
    update({ path: 'mods' });
    await waitFor(() =>
      expect(get.mock.calls.at(-1)?.[1]?.query).toMatchObject({
        path: 'mods',
        sort: 'name',
        offset: 0,
      }),
    );
    expect(selected()).toBeNull();
    await user.type(search(), 'server');
    update({ serverId: 'srv_2' });
    await waitFor(() => expect(get.mock.calls.at(-1)?.[0]).toBe('/servers/srv_2/files'));
    expect(search()).toHaveValue('');
    expect(selected()).toBeNull();
  });

  it('clamps an emptied last page and invalidates all cached listing variants after deletion', async () => {
    let removed = false;
    const { user, post, client } = setup(({ query }) =>
      query?.offset
        ? listing(removed ? [] : ['last.txt'], removed ? 100 : 101, 100)
        : listing(['first.txt'], removed ? 100 : 101),
    );
    post.mockImplementation(async () => {
      removed = true;
      return { deleted: ['world/last.txt'] };
    });
    await screen.findByText('first.txt');
    await user.click(nextPage());
    await user.click(await screen.findByRole('checkbox', { name: 'Select last.txt' }));
    await user.click(within(selected()!).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: /Delete/ }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/servers/srv_1/files/delete', {
        paths: ['world/last.txt'],
      }),
    );
    await screen.findByText('first.txt');
    await waitFor(() =>
      expect(screen.queryByRole('navigation', { name: 'File pages above results' })).toBeNull(),
    );
    expect(selected()).toBeNull();
    expect(
      client.getQueriesData({ queryKey: queryKeys.files.list('srv_1', 'world') }),
    ).toHaveLength(2);
  });

  it('keeps search and breadcrumbs on errors and reports unreadable entries without claiming an empty volume', async () => {
    let fail = false;
    const { user } = setup(({ query }) => {
      if (fail)
        throw new ApiError({
          code: 'service_unavailable',
          status: 503,
          message: 'Folder unavailable',
        });
      return { ...listing(query?.search ? [] : ['initial.txt']), unavailable: 4 };
    });
    await screen.findByText('initial.txt');
    expect(screen.getByText(/4 unavailable/)).toBeInTheDocument();
    fail = true;
    await user.type(search(), 'absent');
    await screen.findByText('Could not read the folder');
    expect(screen.getByRole('navigation', { name: 'Folder path' })).toBeInTheDocument();
    expect(search()).toHaveValue('absent');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Nothing matches this search');
  });

  it('creates exclusively, keeps the conflicting name and never retries as an overwrite', async () => {
    const put = vi
      .spyOn(api, 'put')
      .mockRejectedValue(
        new ApiError({ code: 'already_exists', status: 409, message: 'That file already exists.' }),
      );
    const { user } = setup(() => listing(['first.txt'], 900));
    await screen.findByText('first.txt');
    await user.click(screen.getByRole('button', { name: 'New file' }));
    const dialog = within(await screen.findByRole('dialog'));
    const name = dialog.getByRole('textbox', { name: 'Name' });
    await user.type(name, 'hidden.txt');
    await user.click(dialog.getByRole('button', { name: 'Create file' }));
    expect(await dialog.findByText('That file already exists.')).toBeInTheDocument();
    expect(name).toHaveValue('hidden.txt');
    expect(put).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/files/content', {
      path: 'world/hidden.txt',
      content: '',
      createOnly: true,
    });
  });

  it.each(['world.jar', 'world.tar.bz2', 'world.txz', 'world.zip.part', 'world.mcpack.part'])(
    'does not offer to extract %s',
    async (name) => {
      const { user, post } = setup(() => listing([name]));
      await user.click(await screen.findByRole('button', { name: 'Actions for ' + name }));
      expect(
        await screen.findByRole('menuitem', { name: 'Extract (ZIP or tar only)' }),
      ).toHaveAttribute('aria-disabled', 'true');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([
    'world.tar.gz',
    'world.ZIP',
    'world.mcworld',
    'world.McPack',
    'world.mcaddon',
    'world.MCTEMPLATE',
  ])('requires a separate decision before extracting %s into the current folder', async (name) => {
    const { user, post } = setup(() => listing([name]));
    const actions = await screen.findByRole('button', { name: 'Actions for ' + name });
    await user.click(actions);
    await user.click(await screen.findByRole('menuitem', { name: 'Extract…' }));
    const dialog = await screen.findByRole('alertdialog');
    if (name.toLowerCase().includes('.mc')) {
      expect(dialog).toHaveTextContent(
        'Review the extracted files before selecting a world or enabling a Bedrock pack.',
      );
    } else {
      expect(dialog).not.toHaveTextContent('Bedrock');
    }
    // jsdom has no layout, so the focus trap can fall back to the dialog body.
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: /Replace file|Extract/ })).not.toHaveFocus();
    expect(post).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(post).not.toHaveBeenCalled();
    await user.click(actions);
    await user.click(await screen.findByRole('menuitem', { name: 'Extract…' }));
    const folder = within(await screen.findByRole('alertdialog')).getByRole('textbox', {
      name: /Subfolder/,
    });
    expect(folder).toHaveValue('world');
    await user.clear(folder);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Extract' }),
    );
    expect(post).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/files/extract', {
      path: 'world/' + name,
      destination: 'world',
    });
  });

  it('validates one suggested extraction subfolder and keeps a server collision recoverable', async () => {
    const { user, post } = setup(
      () => ({
        ...listing(['pack.tgz', 'mods', 'existing']),
        entries: [row('pack.tgz'), row('mods'), { ...row('existing'), type: 'directory' }],
      }),
      true,
    );
    post.mockRejectedValueOnce(
      new ApiError({
        code: 'already_exists',
        status: 409,
        message: 'An extracted file already exists.',
      }),
    );
    const trigger = await screen.findByRole('button', { name: 'Actions for pack.tgz' });
    trigger.focus();
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('menuitem', { name: 'Extract…' }));
    const review = within(await screen.findByRole('alertdialog'));
    const folder = review.getByRole('textbox', { name: /Subfolder/ });
    const extract = review.getByRole('button', { name: 'Extract' });
    expect(folder).toHaveValue('pack');
    for (const bad of ['..', 'a/b', 'a\\b', 'mods']) {
      await user.clear(folder);
      await user.type(folder, bad);
      expect(extract).toBeDisabled();
    }
    expect(post).not.toHaveBeenCalled();
    await user.clear(folder);
    await user.type(folder, 'existing');
    expect(extract).toBeEnabled();
    await user.clear(folder);
    await user.type(folder, 'pack');
    await user.click(extract);
    expect(await review.findByRole('alert')).toHaveTextContent('An extracted file already exists.');
    expect(review.getByRole('alert')).toHaveTextContent('Choose a new subfolder name');
    expect(post).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/files/extract', {
      path: 'world/pack.tgz',
      destination: 'world/pack',
    });
    expect(folder).toHaveValue('pack');
    await user.type(folder, '-new');
    expect(review.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(extract).toBeEnabled());
  });

  it('guards Compress before pending state renders and on repeated keyboard activation', async () => {
    const { user, post } = setup(() => listing(['one.txt', 'two.txt']));
    let finish!: (entry: FileEntry) => void;
    post.mockImplementation(
      () =>
        new Promise<FileEntry>((resolve) => {
          finish = resolve;
        }),
    );
    await user.click(await screen.findByRole('button', { name: 'Select all items on this page' }));
    const compress = within(selected()!).getByRole('button', { name: 'Compress' });
    compress.focus();
    act(() => {
      compress.click();
      compress.click();
    });
    await waitFor(() => expect(compress).toHaveAttribute('aria-busy', 'true'));
    expect(compress).toHaveFocus();
    await user.keyboard('{Enter}{Enter}');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/servers/srv_1/files/compress', {
      paths: ['world/one.txt', 'world/two.txt'],
    });

    await user.click(screen.getByRole('button', { name: 'Actions for one.txt' }));
    const action = await screen.findByRole('menuitem', { name: 'Compress' });
    expect(action).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(screen.getByRole('menu')).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    search().focus();
    finish(row('archive.tar.gz'));
    await waitFor(() => expect(selected()).toBeNull());
    expect(search()).toHaveFocus();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps a separate selection when archiving one row and blocks duplicate bulk requests', async () => {
    const { user, post } = setup(() => listing(['one.txt', 'two.txt']));
    let finish!: (entry: FileEntry) => void;
    post.mockImplementation(
      () =>
        new Promise<FileEntry>((resolve) => {
          finish = resolve;
        }),
    );
    await user.click(await screen.findByRole('checkbox', { name: 'Select one.txt' }));
    await user.click(screen.getByRole('button', { name: 'Actions for two.txt' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Compress' }));
    const compress = within(selected()!).getByRole('button', { name: 'Compress' });
    await waitFor(() => expect(compress).toHaveAttribute('aria-busy', 'true'));
    compress.focus();
    await user.keyboard('{Enter}');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/servers/srv_1/files/compress', {
      paths: ['world/two.txt'],
    });
    finish(row('archive.tar.gz'));
    await waitFor(() => expect(compress).toHaveAttribute('aria-busy', 'false'));
    expect(selected()).toHaveTextContent('1 item selected');
  });

  it('retains the selection and allows a deliberate retry after an archive fails', async () => {
    const { user, post } = setup(() => listing(['one.txt', 'two.txt']));
    post
      .mockRejectedValueOnce(new Error('Volume full'))
      .mockResolvedValueOnce(row('archive.tar.gz'));
    await user.click(await screen.findByRole('checkbox', { name: 'Select one.txt' }));
    const compress = within(selected()!).getByRole('button', { name: 'Compress' });
    await user.click(compress);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(compress).toHaveAttribute('aria-busy', 'false'));
    expect(selected()).toHaveTextContent('1 item selected');
    compress.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(selected()).toBeNull());
    expect(screen.getByRole('status')).toHaveFocus();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('keeps Clear accessible on phones when bulk permissions change', async () => {
    const { user, update, post } = setup(() => listing(['one.txt', 'two.txt']));
    await user.click(await screen.findByRole('button', { name: 'Select all items on this page' }));
    const bar = within(selected()!);
    expect(bar.getByText('2 items selected')).toBeVisible();
    const compress = bar.getByRole('button', { name: 'Compress' });
    compress.focus();
    await user.tab();
    expect(bar.getByRole('button', { name: 'Delete' })).toHaveFocus();
    await user.tab();
    const clear = bar.getByRole('button', { name: 'Clear' });
    expect(clear).toHaveFocus();

    update({ canWrite: false, canDelete: false, readOnlyReason: 'permission' });
    expect(compress).toBeDisabled();
    expect(bar.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(clear).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(selected()).toBeNull();
    expect(screen.getByRole('status')).toHaveFocus();
    expect(post).not.toHaveBeenCalled();
  });

  it('lets phone users read and copy the exact name and select an individual row by keyboard', async () => {
    const name = 'region-' + 'long'.repeat(45) + '-β-100% #.mca';
    const { user, update } = setup(() => listing(['first.txt', name]));
    update({ canWrite: false, canDelete: false, readOnlyReason: 'permission' });
    const checkbox = await screen.findByRole('checkbox', { name: 'Select ' + name });
    checkbox.focus();
    await user.keyboard('[Space]');
    expect(checkbox).toBeChecked();
    expect(selected()).toHaveTextContent('1 item selected');
    await user.keyboard('[Space]');
    expect(selected()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Actions for ' + name }));
    const copy = await screen.findByRole('menuitem', { name: /Copy name/ });
    expect(copy).toHaveTextContent(name);
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(copy);
    expect(await navigator.clipboard.readText()).toBe(name);
    await user.click(screen.getByRole('button', { name: 'Actions for first.txt' }));
    const next = await screen.findByRole('menuitem', { name: /Copy name/ });
    expect(next).toHaveTextContent('first.txt');
    expect(next).not.toHaveTextContent(name);
  });

  it('ignores a focus scroll queued before Space and tracks movement after a trigger switch', async () => {
    const { user } = setup(() => listing(['north.txt', 'south.txt']), true);
    const first = await screen.findByRole('button', { name: 'Actions for north.txt' });
    const next = screen.getByRole('button', { name: 'Actions for south.txt' });
    const position = vi
      .spyOn(next, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(20, 160, 44, 44));
    first.focus();
    const queued = new Event('scroll');
    Object.defineProperty(queued, 'timeStamp', { value: Date.now() });
    await user.keyboard(' ');
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(menu).toHaveFocus());
    fireEvent(document, queued);
    expect(first).toHaveAttribute('aria-expanded', 'true');
    expect(menu).toHaveFocus();

    await user.click(next);
    const switched = await screen.findByRole('menu', { name: 'Actions for south.txt' });
    await waitFor(() => expect(switched).toHaveFocus());
    fireEvent.scroll(document);
    expect(next).toHaveAttribute('aria-expanded', 'true');
    expect(first).toHaveAttribute('aria-expanded', 'false');
    position.mockReturnValue(new DOMRect(20, 132, 44, 44));
    const moved = new Event('scroll');
    Object.defineProperty(moved, 'timeStamp', { value: 0 });
    fireEvent(document, moved);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(next).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps only the active trigger expanded and dismisses a menu when its list moves', async () => {
    const { user } = setup(() => listing(['north.txt', 'south.txt']), true);
    const first = await screen.findByRole('button', { name: 'Actions for north.txt' });
    const second = screen.getByRole('button', { name: 'Actions for south.txt' });
    first.focus();
    await user.keyboard('{ArrowDown}');
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(menu).toHaveFocus());
    expect(first).toHaveAttribute('aria-expanded', 'true');
    expect(first).toHaveAttribute('aria-controls', menu.id);
    expect(second).toHaveAttribute('aria-expanded', 'false');
    expect(second).not.toHaveAttribute('aria-controls');
    fireEvent.scroll(menu);
    expect(first).toHaveAttribute('aria-expanded', 'true');
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(-12, 0, 44, 44));
    fireEvent.scroll(screen.getByRole('table').parentElement!);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(first).not.toHaveAttribute('aria-controls');
    await user.click(second);
    const reopened = await screen.findByRole('menu', { name: 'Actions for south.txt' });
    // Ark mounts the menu before it transfers focus and installs the Escape handler.
    await waitFor(() => expect(reopened).toHaveFocus());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(second).toHaveFocus());
    expect(second).toHaveAttribute('aria-expanded', 'false');
    expect(second).not.toHaveAttribute('aria-controls');
  });

  it('dismisses a menu when its button leaves the viewport after a resize', async () => {
    const visible = new Map<Element, (show: boolean) => void>();
    vi.stubGlobal(
      'IntersectionObserver',
      class extends IntersectionObserver {
        constructor(
          private callback: IntersectionObserverCallback,
          private settings?: IntersectionObserverInit,
        ) {
          super(callback, settings);
        }
        override observe(target: Element) {
          // Leave the positioning library's layout-shift observers alone.
          if (this.settings) return;
          visible.set(target, (isIntersecting) =>
            this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this),
          );
        }
      },
    );
    const { user } = setup(() => listing(['world.txt']), true);
    const trigger = await screen.findByRole('button', { name: 'Actions for world.txt' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    await screen.findByRole('menu');
    await waitFor(() => expect(visible.has(trigger)).toBe(true));
    act(() => visible.get(trigger)?.(true));
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    act(() => visible.get(trigger)?.(false));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('withholds cached actions until a revisited page has been verified', async () => {
    let pending = false;
    const { user, get } = setup(({ query }) => {
      if (query?.offset) return listing(['last.txt'], 101, 100);
      if (pending) return new Promise<ListFilesResponse>(() => {});
      return listing(['initial.txt'], 101);
    });
    await screen.findByText('initial.txt');
    await user.click(nextPage());
    await screen.findByText('last.txt');
    pending = true;
    await user.click(pages().getByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('initial.txt')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('uses the multipart fraction for tiny files and never reports more than 100%', async () => {
    const events = new EventTarget();
    class Upload extends EventTarget {
      upload = events;
      open() {}
      setRequestHeader() {}
      send() {}
      abort() {
        this.dispatchEvent(new Event('abort'));
      }
    }
    vi.stubGlobal('XMLHttpRequest', Upload);
    vi.spyOn(api, 'accessToken', 'get').mockReturnValue('fixture');
    const { user, container } = setup(() => listing(['shown.txt']));
    await screen.findByText('shown.txt');
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await user.upload(input, new File(['data'], 'tiny.txt', { type: 'text/plain' }));
    const bar = await screen.findByRole('progressbar');
    const progress = (loaded: number, total: number) =>
      act(() => {
        events.dispatchEvent(
          new ProgressEvent('progress', { lengthComputable: true, loaded, total }),
        );
      });
    progress(100, 200);
    await waitFor(() => expect(bar).toHaveAttribute('aria-valuenow', '50'));
    progress(100, 0);
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    progress(200, 200);
    await waitFor(() => expect(bar).toHaveAttribute('aria-valuenow', '100'));
    progress(225, 200);
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    await user.click(screen.getByRole('button', { name: 'Cancel uploading tiny.txt' }));
  });

  it('prevents invisible upload collisions and retries only after explicit replacement', async () => {
    const sent: URL[] = [];
    class Upload extends EventTarget {
      upload = new EventTarget();
      status = 409;
      responseText = JSON.stringify({
        error: { code: 'already_exists', message: 'That file exists.' },
      });
      open(_method: string, url: string) {
        sent.push(new URL(url, 'http://localhost'));
      }
      setRequestHeader() {}
      send() {
        if (sent.length > 1) this.status = 200;
        queueMicrotask(() => this.dispatchEvent(new Event('load')));
      }
    }
    vi.stubGlobal('XMLHttpRequest', Upload);
    vi.spyOn(api, 'accessToken', 'get').mockReturnValue('fixture');
    const { user, container } = setup(() => listing(['shown.txt'], 180));
    await screen.findByText('shown.txt');
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await user.upload(input, new File(['data'], 'hidden.txt', { type: 'text/plain' }));
    const replace = await screen.findByRole('button', { name: 'Replace file hidden.txt' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.searchParams.get('createOnly')).toBe('true');
    await user.click(replace);
    const dialog = await screen.findByRole('alertdialog');
    // jsdom has no layout, so the focus trap can fall back to the dialog body.
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: /Replace file|Extract/ })).not.toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent).toHaveLength(1);
    await user.click(replace);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Replace file' }),
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.searchParams.has('createOnly')).toBe(false);
    expect(sent[1]?.searchParams.get('path')).toBe('world');
  });
});
