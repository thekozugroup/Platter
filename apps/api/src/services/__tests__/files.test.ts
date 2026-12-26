import { createHash } from 'node:crypto';
import { storedZip } from '../../../../../scripts/fixtures/stored-zip.mjs';
import { createWriteStream } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { json } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { create as tarCreate } from 'tar';
import { LIMITS, readFileResponseSchema } from '@platter/shared';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `services/files.ts` never touches Prisma, so these tests never need a database — just a
 * `DATA_DIR` pointed at a scratch directory before `config.ts` (pulled in transitively via
 * `serverDataDir`) parses the environment.
 */

const workdir = await mkdtemp(path.join(tmpdir(), 'platter-files-'));

process.env['NODE_ENV'] = 'test';
process.env['DATA_DIR'] = path.join(workdir, 'data');
process.env['DATABASE_URL'] = `file:${path.join(workdir, 'unused.db')}`;
process.env['JWT_SECRET'] = 'test-secret-that-is-long-enough-to-pass';

const { serverDataDir, withServerLock } = await import('../lifecycle.js');
const { Deferred } = await import('../../lib/async.js');
const storage = await import('../../lib/storage.js');
const files = await import('../files.js');
const { withDataEdit, withRestoreGuard } = await import('../../lib/restore-guard.js');
const { parseProperties, writeServerProperties } = await import('../../minecraft/properties.js');

const SERVER_ID = 'srv_test';

async function readEditor(name: string) {
  const response = await files.readServerFile(SERVER_ID, name);
  return readFileResponseSchema.parse(await json(response));
}

function root(): string {
  return serverDataDir(SERVER_ID);
}

beforeEach(async () => {
  await rm(root(), { recursive: true, force: true });
  await mkdir(root(), { recursive: true });
});

afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
});

describe('restore exclusion', () => {
  const busy = { code: 'invalid_state', retryable: true };

  it('refuses every file mutation while restoring, even before paths are resolved', async () => {
    await withRestoreGuard(SERVER_ID, async () => {
      const attempts = [
        files.writeServerFile(SERVER_ID, 'config', 'text'),
        files.writeServerFileStream(SERVER_ID, 'upload', Readable.from(['bytes'])),
        files.createServerDirectory(SERVER_ID, 'world'),
        files.renameServerPath(SERVER_ID, 'old', 'new'),
        files.copyServerPath(SERVER_ID, 'old', 'copy'),
        files.deleteServerPaths(SERVER_ID, ['old']),
        files.compressServerPaths(SERVER_ID, ['old']),
        files.extractServerArchive(SERVER_ID, 'archive.tar.gz', ''),
        writeServerProperties(SERVER_ID, parseProperties('pvp=true')),
        withRestoreGuard(SERVER_ID, async () => undefined),
      ];
      await Promise.all(attempts.map((attempt) => expect(attempt).rejects.toMatchObject(busy)));
      expect(await readdir(root())).toEqual([]);
      await expect(withDataEdit('srv_other', async () => 'ok')).resolves.toBe('ok');
    });
    await files.createServerDirectory(SERVER_ID, 'world');
    expect(await readdir(root())).toEqual(['world']);
  });

  it('tracks concurrent uploads until the last finishes without blocking other servers', async () => {
    const first = new PassThrough();
    const second = new PassThrough();
    const a = files.writeServerFileStream(SERVER_ID, 'a', first);
    const b = files.writeServerFileStream(SERVER_ID, 'b', second);
    const restore = (id = SERVER_ID) => withRestoreGuard(id, async () => 'done');
    await expect(restore()).rejects.toMatchObject(busy);
    await expect(restore('srv_other')).resolves.toBe('done');
    first.end('a');
    await a;
    await expect(restore()).rejects.toMatchObject(busy);
    second.end('b');
    await b;
    await expect(restore()).resolves.toBe('done');
  });

  it('releases edit and restore claims on failure', async () => {
    await expect(files.writeServerFile(SERVER_ID, 'missing/config', 'text')).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      withRestoreGuard(SERVER_ID, async () => {
        throw new Error('bad archive');
      }),
    ).rejects.toThrow('bad archive');
    await files.writeServerFile(SERVER_ID, 'config', 'valid');
    expect(await readdir(root())).toEqual(['config']);
  });
});

describe('native file transfers', () => {
  it('round trips arbitrary binary frames and preserves the mode on replacement', async () => {
    const target = path.join(root(), 'sample.dat');
    const data = Buffer.alloc(2 * 1024 * 1024 + 37, 0xff);
    data.set([0, 10, 0, 0, 0, 0, 13, 123, 125]);
    const entry = await files.writeServerFileStream(
      SERVER_ID,
      'sample.dat',
      Readable.from([Buffer.alloc(0), data]),
      true,
    );
    expect(entry).toMatchObject({ sizeBytes: data.length, editable: false, mode: '0600' });
    const download = await files.getServerFileForDownload(SERVER_ID, 'sample.dat');
    const chunks: Buffer[] = [];
    for await (const chunk of download.stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
    await chmod(target, 0o640);
    expect(await files.writeServerFile(SERVER_ID, 'sample.dat', '')).toMatchObject({
      mode: '0640',
      sizeBytes: 0,
    });
    const empty = await files.getServerFileForDownload(SERVER_ID, 'sample.dat');
    for await (const chunk of empty.stream) expect(chunk).toBeUndefined();
    expect(empty.sizeBytes).toBe(0);
  });

  it('reports the worker refusal even if a multipart request has not ended yet', async () => {
    const input = new PassThrough();
    await writeFile(path.join(root(), 'reserved'), 'original');
    try {
      await expect(
        files.writeServerFileStream(SERVER_ID, 'reserved', input, true),
      ).rejects.toMatchObject({
        code: 'already_exists',
      });
      expect(input.readableFlowing).toBe(true);
      expect(await readFile(path.join(root(), 'reserved'), 'utf8')).toBe('original');
    } finally {
      input.end();
    }
  });

  it('handles stream failure before the upload can acquire a worker', async () => {
    const input = new PassThrough();
    const target = path.join(root(), 'early.txt');
    await writeFile(target, 'original');
    const result = files.writeServerFileStream(SERVER_ID, 'early.txt', input);
    input.destroy(new Error('multipart request failed'));
    await expect(result).rejects.toMatchObject({ code: 'bad_request' });
    await withRestoreGuard(SERVER_ID, async () => {
      expect(await readFile(target, 'utf8')).toBe('original');
    });
  });

  it('rejects an interrupted upload without publishing or leaving a pending edit', async () => {
    const input = new PassThrough();
    const controller = new AbortController();
    const pathOnDisk = path.join(root(), 'active.txt');
    await writeFile(pathOnDisk, 'original');
    const writing = files.writeServerFileStream(
      SERVER_ID,
      'active.txt',
      input,
      false,
      controller.signal,
    );
    const rejected = expect(writing).rejects.toMatchObject({ name: 'AbortError' });
    input.write('partial');
    try {
      await vi.waitFor(async () => {
        const siblings = await readdir(path.dirname(root()));
        expect(siblings.some((name) => name.startsWith('.platter-write-'))).toBe(true);
      });
    } finally {
      controller.abort();
      input.end();
    }
    await rejected;
    await withRestoreGuard(SERVER_ID, async () => {
      expect(await readFile(pathOnDisk, 'utf8')).toBe('original');
      expect(await readdir(path.dirname(root()))).toEqual([SERVER_ID]);
    });
  });

  it('frees transfer slots even if a client never starts reading the body', async () => {
    const data = Buffer.alloc(1024 * 1024, 7);
    await writeFile(path.join(root(), 'large'), data);
    for (let batch = 0; batch < 3; batch++) {
      const requests = await Promise.all(
        Array.from({ length: 8 }, () => files.getServerFileForDownload(SERVER_ID, 'large')),
      );
      for (const request of requests) request.stream.destroy();
    }
    const last = await readEditor('large');
    expect(last.content.length).toBe(data.length);
  });

  it('supports safe reads through aliases but refuses to publish through a link', async () => {
    const original = path.join(root(), 'settings');
    await writeFile(original, 'kept');
    await symlink('settings', path.join(root(), 'pointer'));
    expect((await readEditor('pointer')).content).toBe('kept');
    await expect(files.writeServerFile(SERVER_ID, 'pointer', 'changed')).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await readFile(original, 'utf8')).toBe('kept');
  });
});

describe('path safety', () => {
  it('rejects a literal .. traversal even without the schema layer in front of it', async () => {
    await writeFile(path.join(path.dirname(root()), 'escape.txt'), 'nope');
    await expect(readEditor('../escape.txt')).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('rejects an absolute path rather than silently reinterpreting it as relative', async () => {
    await expect(readEditor('/etc/passwd')).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('rejects reading through a symlink whose target escapes the server directory', async () => {
    const secret = path.join(workdir, 'secret.txt');
    await writeFile(secret, 'top secret');
    await symlink(secret, path.join(root(), 'link.txt'));

    await expect(readEditor('link.txt')).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('lists an escaping symlink as a symlink, but still refuses to enter it', async () => {
    const outsideDir = path.join(workdir, 'outside-dir');
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, path.join(root(), 'escape'), 'dir');

    const listing = await files.listServerFiles(SERVER_ID, '');
    expect(listing.entries.find((entry) => entry.name === 'escape')?.type).toBe('symlink');

    await expect(files.listServerFiles(SERVER_ID, 'escape')).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('follows a symlink that stays inside the server directory', async () => {
    await mkdir(path.join(root(), 'real'), { recursive: true });
    await writeFile(path.join(root(), 'real', 'target.txt'), 'inside');
    await symlink(path.join(root(), 'real', 'target.txt'), path.join(root(), 'alias.txt'));

    const result = await readEditor('alias.txt');
    expect(result.content).toBe('inside');
  });

  it('rejects a zip-slip archive instead of writing outside the extraction folder', async () => {
    const staging = await mkdtemp(path.join(workdir, 'zipslip-'));
    const inner = path.join(staging, 'inner');
    await mkdir(inner, { recursive: true });
    await writeFile(path.join(staging, 'evil.txt'), 'pwned');

    // `preservePaths: true` is what makes this archive hostile: without it, tar itself
    // would already have sanitised the `..` out of the entry on the way in.
    const pack = tarCreate({ gzip: true, cwd: inner, preservePaths: true }, ['../evil.txt']);
    const archivePath = path.join(root(), 'evil.tar.gz');
    await pipeline(pack, createWriteStream(archivePath));

    await expect(
      files.extractServerArchive(SERVER_ID, 'evil.tar.gz', 'dest'),
    ).rejects.toMatchObject({
      code: 'bad_request',
    });
    // The entry's real target — one level above the extraction folder, i.e. the server
    // root itself — never received the file the archive tried to plant there.
    expect(await readdir(root())).not.toContain('evil.txt');
  });
});

describe('atomic write', () => {
  it('survives an interrupted write: the previous file is left completely intact', async () => {
    await files.writeServerFile(SERVER_ID, 'config.txt', 'ORIGINAL-CONTENT');

    const failing = new Readable({
      read() {
        this.push('partial-new-data');
        this.destroy(new Error('simulated crash mid-write'));
      },
    });

    await expect(files.writeServerFileStream(SERVER_ID, 'config.txt', failing)).rejects.toThrow();

    const after = await readEditor('config.txt');
    expect(after.content).toBe('ORIGINAL-CONTENT');

    const remaining = await readdir(root());
    expect(remaining.every((name) => !name.startsWith('.platter-tmp-'))).toBe(true);
  });

  it('rejects an upload stream that reports itself truncated, and cleans up after itself', async () => {
    const stream = Readable.from(['some bytes']) as Readable & { truncated?: boolean };
    stream.truncated = true;

    await expect(
      files.writeServerFileStream(SERVER_ID, 'upload.bin', stream),
    ).rejects.toMatchObject({
      code: 'payload_too_large',
    });

    const remaining = await readdir(root());
    expect(remaining).not.toContain('upload.bin');
    expect(remaining.every((name) => !name.startsWith('.platter-tmp-'))).toBe(true);
  });
});

describe('listing and metadata', () => {
  it('flags a text file editable and a binary-extension file not', async () => {
    await writeFile(path.join(root(), 'notes.txt'), 'hello world');
    await writeFile(
      path.join(root(), 'image.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
    );

    const listing = await files.listServerFiles(SERVER_ID, '');
    const text = listing.entries.find((entry) => entry.name === 'notes.txt');
    const image = listing.entries.find((entry) => entry.name === 'image.png');

    expect(text?.editable).toBe(true);
    expect(image?.editable).toBe(false);
    expect(image?.mimeType).toBe('image/png');
  });

  it('sniffs a mislabelled binary file rather than trusting its extension', async () => {
    await writeFile(path.join(root(), 'fake.txt'), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
    const listing = await files.listServerFiles(SERVER_ID, '');
    expect(listing.entries.find((entry) => entry.name === 'fake.txt')?.editable).toBe(false);
  });

  it('caps a read at the byte limit and flags it as truncated', async () => {
    const big = 'A'.repeat(8 * 1024 * 1024 + 100);
    await writeFile(path.join(root(), 'huge.log'), big);

    const result = await readEditor('huge.log');
    expect(result.truncated).toBe(true);
    expect(result.editable).toBe(false);
    expect(result.sha256).toBeUndefined();
    expect(result.content).toHaveLength(8 * 1024 * 1024);
  });
});

describe('directory pages', () => {
  it('orders and filters across pages with canonical relative paths and metadata', async () => {
    await mkdir(path.join(root(), 'packs'));
    await mkdir(path.join(root(), 'packs/World'));
    for (const [name, content] of [
      ['mod10.txt', 'aaa'],
      ['Mod2.txt', 'b'],
      ['notes.txt', 'bytes'],
    ] as const) {
      await writeFile(path.join(root(), 'packs', name), content);
    }
    const head = await files.listServerFiles(SERVER_ID, 'packs', { limit: 2 });
    expect(head).toMatchObject({
      path: 'packs',
      parent: '',
      total: 4,
      limit: 2,
      offset: 0,
      unavailable: 0,
    });
    expect(head.entries.map((row) => row.path)).toEqual(['packs/World', 'packs/Mod2.txt']);
    expect(head.entries[1]).toMatchObject({ type: 'file', editable: true, sizeBytes: 1 });
    expect(Date.parse(head.entries[1]!.modifiedAt)).toBeGreaterThan(0);
    const end = await files.listServerFiles(SERVER_ID, 'packs', { limit: 2, offset: 2 });
    expect(end.entries.map((row) => row.name)).toEqual(['mod10.txt', 'notes.txt']);
    const result = await files.listServerFiles(SERVER_ID, 'packs', {
      search: 'MOD',
      sort: 'size',
      direction: 'desc',
      limit: 1,
    });
    expect(result.total).toBe(2);
    expect(result.entries.map((row) => row.name)).toEqual(['mod10.txt']);
    expect((await files.listServerFiles(SERVER_ID, 'packs', { offset: 99 })).entries).toEqual([]);
  });

  it('reports unsupported files without opening a hard-linked file for read, edit or download', async () => {
    const other = path.join(workdir, 'other-server');
    await writeFile(other, 'shared');
    await link(other, path.join(root(), 'linked'));
    const page = await files.listServerFiles(SERVER_ID, '', { limit: 20 });
    expect(page).toMatchObject({ entries: [], unavailable: 1, total: 0 });
    await expect(readEditor('linked')).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(files.getServerFileForDownload(SERVER_ID, 'linked')).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(files.writeServerFile(SERVER_ID, 'linked', 'edit')).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await readFile(other, 'utf8')).toBe('shared');
  });

  it('does not follow a server root replaced with a symlink or list after client cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(files.listServerFiles(SERVER_ID, '', {}, controller.signal)).rejects.toMatchObject(
      { name: 'AbortError' },
    );
    const moved = path.join(workdir, 'moved');
    await rename(root(), moved);
    await symlink(moved, root(), 'dir');
    await expect(files.listServerFiles(SERVER_ID, '')).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(files.writeServerFile(SERVER_ID, 'world', '')).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(await readdir(moved)).toEqual([]);
  });
});

describe('missing game storage', () => {
  it.each(['missing', 'linked parent'])(
    'blocks file creation, directories and uploads on %s storage',
    async (kind) => {
      const linked = kind === 'linked parent';
      const entry = linked ? path.dirname(root()) : root();
      const moved = entry + '-saved';
      await rename(entry, moved);
      if (linked) await symlink(moved, entry);
      try {
        const failure = { code: linked ? 'bad_request' : 'not_found' };
        await expect(
          files.writeServerFile(SERVER_ID, 'created.txt', 'text', true),
        ).rejects.toMatchObject(failure);
        await expect(files.createServerDirectory(SERVER_ID, 'new')).rejects.toMatchObject(failure);
        await expect(
          files.writeServerFileStream(SERVER_ID, 'upload.txt', Readable.from(['bytes'])),
        ).rejects.toMatchObject(failure);
        expect(await readdir(linked ? path.join(moved, SERVER_ID) : moved)).toEqual([]);
        if (!linked) await expect(lstat(entry)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        if (linked) await rm(entry);
        await rename(moved, entry);
      }
    },
  );
});

describe('mutations', () => {
  it('publishes exactly one simultaneous exclusive creator and leaves no temporary file', async () => {
    const outcomes = await Promise.allSettled([
      files.writeServerFile(SERVER_ID, 'fresh.txt', 'first', true),
      files.writeServerFile(SERVER_ID, 'fresh.txt', 'second', true),
    ]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'already_exists' },
    });
    expect((await readEditor('fresh.txt')).content).toBe(
      outcomes[0]!.status === 'fulfilled' ? 'first' : 'second',
    );
    expect(await readdir(root())).toEqual(['fresh.txt']);
  });

  it('does not replace a game save written during an upload or a dangling link', async () => {
    const pathName = path.join(root(), 'save.dat');
    const source = Readable.from(
      (async function* () {
        yield Buffer.from('upload');
        await writeFile(pathName, 'game');
        yield Buffer.from(' end');
      })(),
    );
    await expect(
      files.writeServerFileStream(SERVER_ID, 'save.dat', source, true),
    ).rejects.toMatchObject({ code: 'already_exists' });
    expect(await readFile(pathName, 'utf8')).toBe('game');
    await symlink('absent', path.join(root(), 'alias'));
    await expect(files.writeServerFile(SERVER_ID, 'alias', 'data', true)).rejects.toMatchObject({
      code: 'already_exists',
    });
    expect((await readdir(root())).sort()).toEqual(['alias', 'save.dat']);
  });

  it('downloads the already checked file when a log rotates', async () => {
    const original = path.join(root(), 'latest.log');
    await writeFile(original, 'original');
    const data = await files.getServerFileForDownload(SERVER_ID, 'latest.log');
    await rename(original, path.join(root(), 'old.log'));
    await writeFile(original, 'later');
    const chunks = [];
    for await (const chunk of data.stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('original');
  });

  it('creates a directory and refuses to recreate it', async () => {
    const entry = await files.createServerDirectory(SERVER_ID, 'plugins');
    expect(entry.type).toBe('directory');
    await expect(files.createServerDirectory(SERVER_ID, 'plugins')).rejects.toMatchObject({
      code: 'already_exists',
    });
  });

  it('renames a file', async () => {
    await files.writeServerFile(SERVER_ID, 'a.txt', 'hi');
    const entry = await files.renameServerPath(SERVER_ID, 'a.txt', 'b.txt');
    expect(entry.path).toBe('b.txt');
    await expect(readEditor('a.txt')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('copies a file without disturbing the original', async () => {
    await files.writeServerFile(SERVER_ID, 'a.txt', 'hi');
    await files.copyServerPath(SERVER_ID, 'a.txt', 'copy.txt');
    expect((await readEditor('a.txt')).content).toBe('hi');
    expect((await readEditor('copy.txt')).content).toBe('hi');
  });

  it('preflights an entire delete selection and copies within the server disk allowance', async () => {
    await mkdir(path.join(root(), 'world'));
    await writeFile(path.join(root(), 'world', 'chunks'), 'saved');
    await expect(files.deleteServerPaths(SERVER_ID, ['world', ''])).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(
      files.copyServerPath(SERVER_ID, 'world', 'copy', { maxTotalBytes: 4 }),
    ).rejects.toMatchObject({ code: 'insufficient_resources' });
    expect(await readdir(root())).toEqual(['world']);
    const result = await files.copyServerPath(SERVER_ID, 'world', 'copy', { maxTotalBytes: 5 });
    expect(result).toMatchObject({
      name: 'copy',
      path: 'copy',
      type: 'directory',
      editable: false,
    });
    expect(await readFile(path.join(root(), 'copy', 'chunks'), 'utf8')).toBe('saved');
  });

  it('refuses recursive edits while a file is being uploaded, even on a different path', async () => {
    await writeFile(path.join(root(), 'world'), 'saved');
    const input = new PassThrough();
    const writing = files.writeServerFileStream(SERVER_ID, 'upload', input);
    try {
      await expect(files.copyServerPath(SERVER_ID, 'world', 'copy')).rejects.toMatchObject({
        code: 'invalid_state',
      });
      await expect(files.deleteServerPaths(SERVER_ID, ['world'])).rejects.toMatchObject({
        code: 'invalid_state',
      });
    } finally {
      input.end('done');
      await writing;
    }
    expect(await readFile(path.join(root(), 'world'), 'utf8')).toBe('saved');
  });

  it('keeps both the source and an existing destination when a rename is refused', async () => {
    await writeFile(path.join(root(), 'old'), 'initial');
    await symlink('missing', path.join(root(), 'occupied'));
    await expect(files.renameServerPath(SERVER_ID, 'old', 'occupied')).rejects.toMatchObject({
      code: 'already_exists',
    });
    expect(await readFile(path.join(root(), 'old'), 'utf8')).toBe('initial');
    expect((await lstat(path.join(root(), 'occupied'))).isSymbolicLink()).toBe(true);
  });

  it('refuses to delete the server root', async () => {
    await expect(files.deleteServerPaths(SERVER_ID, [''])).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('deletes files and is idempotent about ones already gone', async () => {
    await files.writeServerFile(SERVER_ID, 'a.txt', 'hi');
    const result = await files.deleteServerPaths(SERVER_ID, ['a.txt', 'never-existed.txt']);
    expect(result.deleted).toEqual(['a.txt']);
  });
});

describe('compress / extract', () => {
  it('refuses competing edits and keeps the lifecycle lock until the native job has finished', async () => {
    await writeFile(path.join(root(), 'notes'), 'hello');
    const started = new Deferred<void>();
    const release = new Deferred<void>();
    const native = storage.runFileArchive;
    const worker = vi.spyOn(storage, 'runFileArchive').mockImplementationOnce(async (input) => {
      started.resolve(undefined);
      await release.promise;
      return native(input);
    });
    const controller = new AbortController();
    const job = files.compressServerPaths(SERVER_ID, ['notes'], 'held.gz', {
      signal: controller.signal,
    });
    try {
      await started.promise;
      controller.abort();
      const next = vi.fn(async () => undefined);
      const lifecycle = withServerLock(SERVER_ID, next);
      const busy = { code: 'invalid_state', retryable: true };
      await expect(files.writeServerFile(SERVER_ID, 'notes', 'other')).rejects.toMatchObject(busy);
      await expect(withRestoreGuard(SERVER_ID, async () => undefined)).rejects.toMatchObject(busy);
      await expect(
        files.extractServerArchive(SERVER_ID, 'held.gz', 'target'),
      ).rejects.toMatchObject(busy);
      expect(next).not.toHaveBeenCalled();
      release.resolve(undefined);
      await expect(job).resolves.toMatchObject({ name: 'held.gz', editable: false });
      await lifecycle;
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([job]);
      worker.mockRestore();
    }
  });

  it('lets a queued browser request cancel without claiming files or starting work', async () => {
    const release = new Deferred<void>();
    const active = [
      storage.withArchiveSlot(() => release.promise),
      storage.withArchiveSlot(() => release.promise),
    ];
    try {
      const controller = new AbortController();
      const queued = files.compressServerPaths(SERVER_ID, [''], 'queued.gz', {
        signal: controller.signal,
      });
      await files.writeServerFile(SERVER_ID, 'free', 'allowed');
      controller.abort();
      await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      release.resolve(undefined);
      await Promise.all(active);
    }
    expect(await readdir(root())).toEqual(['free']);
  });

  it('refuses archiving during an upload and enforces the compression budget without partial output', async () => {
    await writeFile(path.join(root(), 'notes'), 'hello');
    const save = () =>
      files.compressServerPaths(SERVER_ID, ['notes'], 'short.gz', { maxTotalBytes: 4 });
    await withDataEdit(SERVER_ID, async () => {
      await expect(save()).rejects.toMatchObject({ code: 'invalid_state', retryable: true });
    });
    await expect(save()).rejects.toMatchObject({ code: 'insufficient_resources' });
    expect(await readdir(root())).toEqual(['notes']);
    await expect(
      files.compressServerPaths(SERVER_ID, ['notes'], 'short.gz'),
    ).resolves.toMatchObject({ name: 'short.gz' });
  });

  it('preserves every live file on a late nested collision and adds only missing files on retry', async () => {
    await mkdir(path.join(root(), 'world'));
    await writeFile(path.join(root(), 'world/notes'), 'archived');
    await writeFile(path.join(root(), 'other'), 'other');
    await files.compressServerPaths(SERVER_ID, ['other', 'world/notes'], 'manual.gz');
    await mkdir(path.join(root(), 'existing/world'), { recursive: true });
    await writeFile(path.join(root(), 'existing/world/notes'), 'current');
    await writeFile(path.join(root(), 'existing/world/keep'), 'keep');
    const extract = () => files.extractServerArchive(SERVER_ID, 'manual.gz', 'existing');
    await expect(extract()).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('empty folder'),
    });
    expect(await readdir(path.join(root(), 'existing'))).toEqual(['world']);
    expect(await readFile(path.join(root(), 'existing/world/notes'), 'utf8')).toBe('current');
    await rm(path.join(root(), 'existing/world/notes'));
    await expect(extract()).resolves.toMatchObject({ path: 'existing', type: 'directory' });
    expect(await readFile(path.join(root(), 'existing/world/notes'), 'utf8')).toBe('archived');
    expect(await readFile(path.join(root(), 'existing/world/keep'), 'utf8')).toBe('keep');
    expect(await readFile(path.join(root(), 'existing/other'), 'utf8')).toBe('other');
  });

  it('rejects linked sources and destination parents even when they resolve inside the server', async () => {
    await mkdir(path.join(root(), 'real'));
    await writeFile(path.join(root(), 'real/file'), 'bytes');
    await symlink('real', path.join(root(), 'alias'));
    await files.compressServerPaths(SERVER_ID, ['real/file'], 'safe.gz');
    await symlink('safe.gz', path.join(root(), 'shortcut'));
    await link(path.join(root(), 'real/file'), path.join(root(), 'hard'));
    for (const job of [
      () => files.compressServerPaths(SERVER_ID, ['alias/file'], 'bad.gz'),
      () => files.compressServerPaths(SERVER_ID, ['safe.gz'], 'alias/bad.gz'),
      () => files.compressServerPaths(SERVER_ID, ['hard'], 'bad.gz'),
      () => files.extractServerArchive(SERVER_ID, 'shortcut', 'out'),
      () => files.extractServerArchive(SERVER_ID, 'safe.gz', 'alias/out'),
    ])
      await expect(job()).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readdir(path.join(root(), 'real'))).toEqual(['file']);
    await expect(lstat(path.join(root(), 'out'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('supports plain tar in the server root and invalidates cached disk readings on publication', async () => {
    const temp = await mkdtemp(path.join(workdir, 'plain-'));
    await writeFile(path.join(temp, 'plain.txt'), 'hello');
    const archive = path.join(root(), 'plain.tar');
    await pipeline(tarCreate({ cwd: temp }, ['plain.txt']), createWriteStream(archive));
    const before = await storage.measureDiskUsage(root());
    const inode = (await lstat(root())).ino;
    await expect(files.extractServerArchive(SERVER_ID, 'plain.tar', '')).resolves.toMatchObject({
      path: '',
      type: 'directory',
    });
    expect((await lstat(root())).ino).toBe(inode);
    expect(await storage.measureDiskUsage(root())).toBe(before + 5);
  });

  it('imports a nested ZIP world under the extraction budget without touching earlier files', async () => {
    const payload = Buffer.from('pine ridge');
    const name = 'Pine Ridge.ZIP';
    await writeFile(path.join(root(), name), storedZip('region/notes.txt', payload));
    const extract = (maxTotalBytes: number) =>
      files.extractServerArchive(SERVER_ID, name, 'world', { maxTotalBytes });

    await expect(extract(payload.length - 1)).rejects.toMatchObject({ code: 'payload_too_large' });
    await expect(lstat(path.join(root(), 'world'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(extract(payload.length)).resolves.toMatchObject({
      path: 'world',
      type: 'directory',
    });
    const note = path.join(root(), 'world', 'region', 'notes.txt');
    expect(await readFile(note)).toEqual(payload);
    await writeFile(note, 'updated');
    await expect(extract(payload.length)).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(note, 'utf8')).toBe('updated');
  });

  it('leaves an unrelated .part file alone when creating an archive', async () => {
    const existing = path.join(root(), 'manual.tar.gz.part');
    await writeFile(existing, 'in progress');
    await writeFile(path.join(root(), 'notes'), 'text');
    await files.compressServerPaths(SERVER_ID, ['notes'], 'manual.tar.gz');
    expect(await readFile(existing, 'utf8')).toBe('in progress');
  });

  it('round-trips a folder through a .tar.gz archive', async () => {
    await mkdir(path.join(root(), 'world'), { recursive: true });
    await writeFile(path.join(root(), 'world', 'level.dat'), 'level-data');

    const archive = await files.compressServerPaths(SERVER_ID, ['world'], 'backup.tar.gz');
    expect(archive.name).toBe('backup.tar.gz');

    await files.deleteServerPaths(SERVER_ID, ['world']);
    await files.extractServerArchive(SERVER_ID, 'backup.tar.gz', 'restored');

    const restored = await readEditor('restored/world/level.dat');
    expect(restored.content).toBe('level-data');
  });

  it('defaults the archive name next to the files being compressed', async () => {
    await mkdir(path.join(root(), 'sub'), { recursive: true });
    await writeFile(path.join(root(), 'sub', 'a.txt'), 'a');

    const archive = await files.compressServerPaths(SERVER_ID, ['sub/a.txt']);
    expect(archive.path.startsWith('sub/archive-')).toBe(true);
  });

  it('writes nothing at all when a later entry escapes the destination', async () => {
    const staging = await mkdtemp(path.join(workdir, 'partial-'));
    const inner = path.join(staging, 'inner');
    await mkdir(inner, { recursive: true });
    await writeFile(path.join(inner, 'harmless.txt'), 'written before the hostile entry');
    await writeFile(path.join(staging, 'evil.txt'), 'pwned');

    // Order matters: the good member is streamed — and, before the fix, extracted — before
    // tar ever reaches the one that makes it refuse the archive.
    const pack = tarCreate({ gzip: true, cwd: inner, preservePaths: true }, [
      'harmless.txt',
      '../evil.txt',
    ]);
    const archivePath = path.join(root(), 'mixed.tar.gz');
    await pipeline(pack, createWriteStream(archivePath));

    await expect(
      files.extractServerArchive(SERVER_ID, 'mixed.tar.gz', 'dest'),
    ).rejects.toMatchObject({
      code: 'bad_request',
    });

    // "Fails the whole extraction rather than writing anything past it" has to mean the
    // entries before it too, or a refused archive still leaves its payload on disk.
    await expect(lstat(path.join(root(), 'dest'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(root())).not.toContain('evil.txt');
  });

  it('refuses an archive that unpacks past the budget, and writes none of it', async () => {
    // Highly compressible: ~1 MB of zeros per member, well inside node-tar's 1000:1 ratio
    // guard, which is exactly why that guard is not a size limit.
    const staging = await mkdtemp(path.join(workdir, 'bomb-'));
    const payload = Buffer.alloc(1024 * 1024);
    for (const name of ['a.bin', 'b.bin', 'c.bin']) {
      await writeFile(path.join(staging, name), payload);
    }
    const pack = tarCreate({ gzip: true, cwd: staging }, ['a.bin', 'b.bin', 'c.bin']);
    const archivePath = path.join(root(), 'bomb.tar.gz');
    await pipeline(pack, createWriteStream(archivePath));

    await expect(
      files.extractServerArchive(SERVER_ID, 'bomb.tar.gz', 'dest', {
        maxTotalBytes: 2 * 1024 * 1024,
      }),
    ).rejects.toMatchObject({ code: 'payload_too_large' });

    // Nothing over budget reaches the disk, and the refusal takes the whole archive with it.
    await expect(lstat(path.join(root(), 'dest'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(root())).every((name) => !name.startsWith('.platter-extract-'))).toBe(
      true,
    );
  });

  it('extracts an archive that fits inside the budget', async () => {
    const staging = await mkdtemp(path.join(workdir, 'small-'));
    await writeFile(path.join(staging, 'a.bin'), Buffer.alloc(1024 * 1024));
    const pack = tarCreate({ gzip: true, cwd: staging }, ['a.bin']);
    await pipeline(pack, createWriteStream(path.join(root(), 'small.tar.gz')));

    await files.extractServerArchive(SERVER_ID, 'small.tar.gz', 'fits', {
      maxTotalBytes: 4 * 1024 * 1024,
    });
    expect(await readdir(path.join(root(), 'fits'))).toEqual(['a.bin']);
  });

  it('leaves no staging directory behind after a successful extract', async () => {
    await mkdir(path.join(root(), 'world'), { recursive: true });
    await writeFile(path.join(root(), 'world', 'level.dat'), 'level-data');
    await files.compressServerPaths(SERVER_ID, ['world'], 'clean.tar.gz');

    await files.extractServerArchive(SERVER_ID, 'clean.tar.gz', 'out');
    const remaining = await readdir(root());
    expect(remaining.every((name) => !name.startsWith('.platter-extract-'))).toBe(true);
  });
});

describe('symlinks are objects, not the things they point at', () => {
  it('deletes the link and leaves its target alone', async () => {
    await mkdir(path.join(root(), 'realdir'), { recursive: true });
    await writeFile(path.join(root(), 'realdir', 'keep.txt'), 'the world folder');
    await symlink(path.join(root(), 'realdir'), path.join(root(), 'link'), 'dir');

    const result = await files.deleteServerPaths(SERVER_ID, ['link']);
    expect(result.deleted).toEqual(['link']);

    // Deleting what the file list showed as a shortcut must not take the folder with it.
    expect(await readdir(root())).toContain('realdir');
    expect(await readdir(path.join(root(), 'realdir'))).toEqual(['keep.txt']);
    expect(await readdir(root())).not.toContain('link');
  });

  it('deletes a link whose target is outside the sandbox, without touching the target', async () => {
    const outside = path.join(workdir, 'outside-target');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.txt'), 'not ours to delete');
    await symlink(outside, path.join(root(), 'escape'), 'dir');

    await files.deleteServerPaths(SERVER_ID, ['escape']);
    expect(await readdir(root())).not.toContain('escape');
    expect(await readdir(outside)).toEqual(['secret.txt']);
  });

  it('renames the link rather than moving its target', async () => {
    await mkdir(path.join(root(), 'realdir'), { recursive: true });
    await writeFile(path.join(root(), 'realdir', 'keep.txt'), 'the world folder');
    await symlink(path.join(root(), 'realdir'), path.join(root(), 'link'), 'dir');

    await files.renameServerPath(SERVER_ID, 'link', 'moved');

    const entries = await readdir(root());
    expect(entries).toContain('realdir');
    expect(entries).toContain('moved');
    expect(entries).not.toContain('link');
    expect(await readdir(path.join(root(), 'realdir'))).toEqual(['keep.txt']);
  });
});

describe('text editor revisions', () => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const save = (content: string, ifSha256?: string, createOnly = false) =>
    files.writeServerFile(SERVER_ID, 'edit.txt', content, createOnly, undefined, ifSha256);

  it('round trips exact bytes including BOM, CRLF, Unicode and the empty file', async () => {
    const content = '\uFEFFfirst\r\n世界 🌎\r\n';
    await writeFile(path.join(root(), 'edit.txt'), content);
    const snapshot = await readEditor('edit.txt');
    expect(snapshot).toMatchObject({
      content,
      sha256: digest(content),
      editable: true,
      sizeBytes: Buffer.byteLength(content),
    });
    const update = await save('', snapshot.sha256);
    expect(update.sha256).toBe(digest(''));
    expect((await readEditor('edit.txt')).sha256).toBe(update.sha256);
    const next = await save('now edited', update.sha256);
    expect(next.sha256).toBe(digest('now edited'));
    expect(await readFile(path.join(root(), 'edit.txt'), 'utf8')).toBe('now edited');
  });

  it('refuses stale and missing revisions and never combines them with createOnly', async () => {
    const previous = await save('old', undefined, true);
    await writeFile(path.join(root(), 'edit.txt'), 'new');
    await expect(save('edit', previous.sha256)).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(path.join(root(), 'edit.txt'), 'utf8')).toBe('new');
    await rm(path.join(root(), 'edit.txt'));
    await expect(save('edit', previous.sha256)).rejects.toMatchObject({ code: 'conflict' });
    await expect(save('edit', previous.sha256, true)).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(save('edit', 'invalid')).rejects.toMatchObject({ code: 'bad_request' });
    expect(await readdir(root())).toEqual([]);
    await save('old client');
    await save('updated unconditionally');
    expect(await readFile(path.join(root(), 'edit.txt'), 'utf8')).toBe('updated unconditionally');
  });

  it('allows only one of two different saves from the same revision', async () => {
    const initial = await save('initial');
    const results = await Promise.allSettled([
      save('A', initial.sha256),
      save('B', initial.sha256),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'conflict' },
    });
    expect(await readFile(path.join(root(), 'edit.txt'), 'utf8')).toBe(
      results[0]?.status === 'fulfilled' ? 'A' : 'B',
    );
  });

  it('makes a preview read-only when invalid bytes or a NUL appear after the sniff prefix', async () => {
    for (const invalid of [[0xff], [0], [0xe2, 0x82]]) {
      const bytes = Buffer.concat([Buffer.alloc(513, 65), Buffer.from(invalid)]);
      await writeFile(path.join(root(), 'edit.txt'), bytes);
      const preview = await readEditor('edit.txt');
      expect(preview).toMatchObject({ editable: false, truncated: false });
      expect(preview.sha256).toBeUndefined();
      expect((await readFile(path.join(root(), 'edit.txt'))).equals(bytes)).toBe(true);
    }
    for (const invalid of ['nul\0', '\ud800']) {
      await expect(save(invalid)).rejects.toMatchObject({ code: 'bad_request' });
    }
  });

  it('enforces the byte cap on decoded text, while a complete larger preview still has a revision', async () => {
    const exact = '😀'.repeat(LIMITS.maxFileEditBytes / 4);
    expect((await save(exact)).sizeBytes).toBe(LIMITS.maxFileEditBytes);
    await expect(save(exact + '!')).rejects.toMatchObject({ code: 'payload_too_large' });
    expect((await lstat(path.join(root(), 'edit.txt'))).size).toBe(LIMITS.maxFileEditBytes);
    const input = exact + '!';
    await writeFile(path.join(root(), 'edit.txt'), input);
    const read = await readEditor('edit.txt');
    expect(read).toMatchObject({ editable: false, truncated: false, sha256: digest(input) });
  });

  it('leaves an oversized properties file or mod manifest read-only', async () => {
    await mkdir(path.join(root(), '.platter'));
    for (const [name, limit] of [
      ['server.properties', 256 * 1024],
      ['.platter/mods.json', 2 * 1024 * 1024],
    ] as const) {
      const large = 'x'.repeat(limit + 1);
      await writeFile(path.join(root(), name), large);
      const read = await readEditor(name);
      expect(read).toMatchObject({ editable: false, truncated: false, sha256: digest(large) });
      await expect(
        files.writeServerFile(SERVER_ID, name, 'small', false, undefined, read.sha256),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect((await lstat(path.join(root(), name))).size).toBe(limit + 1);
    }
  });
});
