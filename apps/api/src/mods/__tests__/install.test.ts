import { createHash } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  mkdir,
  readdir,
  writeFile,
  symlink,
  link,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * The download boundary.
 *
 * `services/files.ts`-style setup: nothing here touches Prisma, so the environment just
 * needs a scratch `DATA_DIR` before `config.ts` is pulled in transitively.
 */

const workdir = await mkdtemp(path.join(tmpdir(), 'platter-install-'));

process.env['NODE_ENV'] = 'test';
process.env['DATA_DIR'] = path.join(workdir, 'data');
process.env['DATABASE_URL'] = `file:${path.join(workdir, 'unused.db')}`;
process.env['JWT_SECRET'] = 'test-secret-that-is-long-enough-to-pass';

const { serverDataDir } = await import('../../lib/paths.js');
const streams = await import('../../lib/file-stream.js');
const native = await import('../../lib/native.js');
const {
  installModFile,
  installAndRecord,
  uninstallAndForget,
  removeModFile,
  readModManifest,
  recordInstalledMod,
} = await import('../install.js');
import type { ModFile } from '../registry.js';

afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
});

const BODY = 'jar-bytes';
const SHA512 = createHash('sha512').update(BODY).digest('hex');

function modFile(url: string): ModFile {
  return {
    filename: 'example-1.0.0.jar',
    url,
    sizeBytes: BODY.length,
    sha512: SHA512,
    sha1: null,
  };
}

function okResponse(): Response {
  return new Response(BODY, { status: 200 });
}

function redirectTo(location: string): Response {
  // `Response.redirect` refuses a relative URL, so the header is set by hand — which is
  // also what a real CDN sends.
  return new Response(null, { status: 302, headers: { location } });
}

/**
 * A fetch that behaves like the platform's: it chases redirects itself unless the caller
 * asked for `manual`.
 *
 * Without this the test would pass against the old code by accident — a stub that hands a
 * 302 straight back makes `redirect: 'follow'` look like it refused something.
 */
function fakeFetch(
  route: (url: string) => Response,
  seen: string[],
): (input: string, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    let url = input;
    for (let hop = 0; hop < 10; hop += 1) {
      seen.push(url);
      const response = route(url);
      if (init?.redirect === 'manual' || response.status !== 302) return response;
      url = new URL(response.headers.get('location') ?? '', url).toString();
    }
    throw new Error('too many redirects');
  };
}

async function provision(serverId: string) {
  await mkdir(serverDataDir(serverId), { recursive: true });
  return serverId;
}

describe('mod download redirects', () => {
  it('rejects a same-host redirect from an individual jar to a pack archive', async () => {
    const seen: string[] = [];
    const url = 'https://cdn.modrinth.com/data/AAAA/mod.jar';
    await expect(
      installModFile({
        serverId: await provision('srv_pack_redirect'),
        target: 'mods',
        source: 'modrinth',
        file: modFile(url),
        fetch: fakeFetch(() => redirectTo('/versions/1/release.mrpack?filename=mod.jar'), seen),
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(seen).toEqual([url]);
  });

  it('writes every streamed chunk in order before publishing the verified file', async () => {
    const installed = await installModFile({
      serverId: await provision('srv_chunks'),
      target: 'mods',
      source: 'modrinth',
      file: modFile('https://cdn.modrinth.com/data/AAAA/mod.jar'),
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const byte of BODY) controller.enqueue(Buffer.from(byte));
              controller.close();
            },
          }),
        ),
    });
    expect(await readFile(installed.absolutePath, 'utf8')).toBe(BODY);
  });

  it("refuses a redirect that leaves the source's own file hosts", async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch(
      (url) =>
        url.startsWith('https://cdn.modrinth.com/')
          ? redirectTo('https://attacker.example/payload.jar')
          : okResponse(),
      seen,
    );

    await expect(
      installModFile({
        serverId: await provision('srv_redirect'),
        target: 'mods',
        source: 'modrinth',
        file: modFile('https://cdn.modrinth.com/data/AAAA/versions/1/example-1.0.0.jar'),
        fetch: fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'service_unavailable' });

    // The allowlist has to hold for the whole transfer, not just its first request: with
    // `redirect: 'follow'` the attacker's host was fetched and only the checksum stopped it.
    expect(seen).toEqual(['https://cdn.modrinth.com/data/AAAA/versions/1/example-1.0.0.jar']);
  });

  it('follows a redirect that stays on an allowed host', async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch(
      (url) => (url.endsWith('/final.jar') ? okResponse() : redirectTo('/data/AAAA/final.jar')),
      seen,
    );

    const installed = await installModFile({
      serverId: await provision('srv_redirect_ok'),
      target: 'mods',
      source: 'modrinth',
      file: modFile('https://cdn.modrinth.com/data/AAAA/versions/1/example-1.0.0.jar'),
      fetch: fetchImpl,
    });

    expect(seen[1]).toBe('https://cdn.modrinth.com/data/AAAA/final.jar');
    expect(installed.sha512).toBe(SHA512);
  });

  it('gives up rather than chasing a redirect loop', async () => {
    const seen: string[] = [];
    const fetchImpl = fakeFetch(() => redirectTo('https://cdn.modrinth.com/loop.jar'), seen);

    await expect(
      installModFile({
        serverId: await provision('srv_redirect_loop'),
        target: 'mods',
        source: 'modrinth',
        file: modFile('https://cdn.modrinth.com/data/AAAA/versions/1/example-1.0.0.jar'),
        fetch: fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(seen.length).toBeLessThanOrEqual(6);
  });
});

import type { InstalledMod } from '../resolve.js';

const base = modFile('https://cdn.modrinth.com/data/project/file.jar');
const request = (serverId: string) => ({
  serverId,
  source: 'modrinth' as const,
  target: 'mods' as const,
  file: base,
  fetch: async () => okResponse(),
});

function oldJar(): InstalledMod {
  return {
    source: 'modrinth',
    projectId: 'example',
    versionId: 'v1',
    versionNumber: '1',
    title: 'Example',
    slug: 'example',
    target: 'mods',
    filename: base.filename,
    sizeBytes: 3,
    sha512: createHash('sha512').update('old').digest('hex'),
    sha1: null,
    gameVersions: [],
    loaders: [],
    publishedAt: null,
    installedAt: new Date().toISOString(),
    installedById: null,
    installedByName: null,
    proposalId: null,
  };
}

async function fixture(server: string) {
  const root = serverDataDir(server);
  const jar = path.join(root, 'mods', base.filename);
  const backupNames = async () =>
    (await readdir(path.dirname(root))).filter((n) => n.startsWith('.platter-jar-'));
  await mkdir(path.dirname(jar), { recursive: true });
  await writeFile(jar, 'old');
  return { root, jar, backupNames };
}

describe('missing game storage', () => {
  it('refuses to create server storage to install the first mod', async () => {
    const initial = request(await provision('srv_missing_root'));
    const root = serverDataDir(initial.serverId);
    await rename(root, root + '-saved');
    const fetch = vi.fn(initial.fetch);
    const record = vi.fn(async () => oldJar());
    await expect(installAndRecord({ ...initial, fetch }, record)).rejects.toMatchObject({
      code: 'invalid_state',
    });
    await expect(installModFile({ ...initial, fetch })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not recreate an absent game directory when saving the manifest', async () => {
    const id = await provision('srv_gone_manifest');
    const root = serverDataDir(id);
    await rename(root, root + '-saved');
    await expect(recordInstalledMod(id, oldJar())).rejects.toMatchObject({ code: 'not_found' });
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('verified native JAR installation', () => {
  it('requires every provided digest, matches declared sizes, and accepts missing provider sizes', async () => {
    const initial = request(await provision('srv_jar_verify'));
    for (const bad of [
      { sizeBytes: BODY.length - 1 },
      { sizeBytes: BODY.length + 1 },
      { sha1: '0'.repeat(40) },
    ]) {
      await expect(installModFile({ ...initial, file: { ...base, ...bad } })).rejects.toMatchObject(
        { code: 'conflict' },
      );
    }
    const result = await installModFile({
      ...initial,
      file: { ...base, sizeBytes: 0, sha512: SHA512.toUpperCase() },
    });
    expect(result).toMatchObject({
      sizeBytes: BODY.length,
      sha512: SHA512,
      sha1: createHash('sha1').update(BODY).digest('hex'),
    });
  });

  it('refuses unowned collisions, edited old bytes, and a wrong replacement hash', async () => {
    const initial = request('srv_jar_collision');
    const { jar } = await fixture(initial.serverId);
    await expect(installModFile(initial)).rejects.toMatchObject({ code: 'already_exists' });
    await expect(
      installModFile({
        ...initial,
        previous: oldJar(),
        file: { ...base, sha512: 'a'.repeat(128) },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(jar, 'utf8')).toBe('old');
    await writeFile(jar, 'new');
    await expect(installModFile({ ...initial, previous: oldJar() })).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      removeModFile(initial.serverId, 'mods', base.filename, oldJar()),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(jar, 'utf8')).toBe('new');
  });

  it('updates an owned JAR, then removes it idempotently', async () => {
    const initial = request('srv_jar_update');
    const { jar, backupNames } = await fixture(initial.serverId);
    const record = await installAndRecord({ ...initial, previous: oldJar() }, async (file) => ({
      ...oldJar(),
      ...file,
    }));
    expect(await readFile(jar, 'utf8')).toBe(BODY);
    expect(await backupNames()).toEqual([]);
    for (let i = 0; i < 2; i++)
      await removeModFile(initial.serverId, 'mods', base.filename, record);
    await expect(stat(jar)).rejects.toMatchObject({ code: 'ENOENT' });
    await mkdir(jar);
    await expect(
      removeModFile(initial.serverId, 'mods', base.filename, record),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect((await stat(jar)).isDirectory()).toBe(true);
  });

  it('refuses unsafe parent directories, hardlinks and oversized manifests', async () => {
    const initial = request('srv_jar_links');
    const { root, jar } = await fixture(initial.serverId);
    const outside = await mkdtemp(path.join(workdir, 'outside-'));
    await link(jar, path.join(outside, 'untouched'));
    await expect(installModFile({ ...initial, previous: oldJar() })).rejects.toMatchObject({
      code: 'conflict',
    });
    await rm(path.dirname(jar), { recursive: true });
    await symlink(outside, path.dirname(jar));
    await symlink(outside, path.join(root, '.platter'));
    await expect(installModFile(initial)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(recordInstalledMod(initial.serverId, oldJar())).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(await readdir(outside)).toEqual(['untouched']);
    await rm(path.join(root, '.platter'));
    await mkdir(path.join(root, '.platter'));
    await writeFile(path.join(root, '.platter/mods.json'), Buffer.alloc(2 * 1024 * 1024 + 1));
    await expect(readModManifest(initial.serverId)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('undoes a manifest failure both for updates and repairs of a missing JAR', async () => {
    const initial = request('srv_jar_undo');
    const { jar, backupNames } = await fixture(initial.serverId);
    for (const exists of [true, false]) {
      if (!exists) await rm(jar);
      await expect(
        installAndRecord({ ...initial, previous: oldJar() }, async () => {
          throw new Error('manifest unavailable');
        }),
      ).rejects.toThrow('undone');
      if (exists) expect(await readFile(jar, 'utf8')).toBe('old');
      else await expect(stat(jar)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await backupNames()).toEqual([]);
    }
  });

  it('never turns a deletion during download into permission to create a replacement', async () => {
    const initial = request('srv_jar_deleted');
    const { root, jar, backupNames } = await fixture(initial.serverId);
    const record = vi.fn(async () => oldJar());
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        installAndRecord(
          {
            ...initial,
            previous: oldJar(),
            fetch: async () => {
              await rm(jar);
              return okResponse();
            },
          },
          record,
        ),
      ).rejects.toMatchObject({
        code: 'conflict',
        retryable: false,
        message: expect.stringContaining('.platter-jar-'),
      });
      expect(record).not.toHaveBeenCalled();
      await expect(stat(jar)).rejects.toMatchObject({ code: 'ENOENT' });
      const names = await backupNames();
      expect(names).toHaveLength(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(names[0]!));
      expect(JSON.stringify(warning.mock.calls)).not.toContain('https://');
      const backup = path.join(path.dirname(root), names[0]!);
      expect(await readFile(path.join(backup, 'mods', base.filename), 'utf8')).toBe('old');
      await rm(backup, { recursive: true });
    } finally {
      warning.mockRestore();
    }
  });

  it('cleans up after a refused download when a legacy size-zero record still verifies', async () => {
    const initial = request('srv_jar_intact');
    const { jar, backupNames } = await fixture(initial.serverId);
    const record = vi.fn(async () => oldJar());
    await expect(
      installAndRecord(
        {
          ...initial,
          previous: { ...oldJar(), sizeBytes: 0 },
          fetch: async () => new Response(null, { status: 503 }),
        },
        record,
      ),
    ).rejects.toMatchObject({ code: 'service_unavailable', retryable: true });
    expect(record).not.toHaveBeenCalled();
    expect(await readFile(jar, 'utf8')).toBe('old');
    expect(await backupNames()).toEqual([]);
  });

  it('does not undo an external deletion during compensation', async () => {
    const initial = request('srv_jar_removed_rollback');
    const { root, jar, backupNames } = await fixture(initial.serverId);
    await expect(
      installAndRecord({ ...initial, previous: oldJar() }, async () => {
        await rm(jar);
        throw Error('cannot record');
      }),
    ).rejects.toThrow(/\.platter-jar-.*\/mods\/example-1.0.0.jar/);
    await expect(stat(jar)).rejects.toMatchObject({ code: 'ENOENT' });
    const names = await backupNames();
    expect(names).toHaveLength(1);
    const directory = path.join(path.dirname(root), names[0]!);
    expect(await readFile(path.join(directory, 'mods', base.filename), 'utf8')).toBe('old');
    await rm(directory, { recursive: true });
  });

  it.each([
    { copied: 'yes' },
    { copied: true },
    { copied: true, sizeBytes: 1 },
    { copied: true, sizeBytes: 3, unexpected: 42 },
    { copied: false, warning: 'bad' },
    { copied: false },
  ])('rejects a malformed or inconsistent recovery response %j', async (data) => {
    const spy = vi
      .spyOn(native, 'runNative')
      .mockImplementationOnce(async (_worker, _input, schema) =>
        native.nativeResult(JSON.stringify({ ok: true, data }), schema),
      );
    try {
      await expect(
        streams.copyNativeJar({
          root: serverDataDir('srv_jar_response'),
          journal: '.platter-jar-abc123',
          path: 'mods/test.jar',
          restore: true,
          expected: { sizeBytes: 3, sha1: null, sha512: oldJar().sha512 },
        }),
      ).rejects.toMatchObject({ code: 'service_unavailable' });
    } finally {
      spy.mockRestore();
    }
  });

  it('retains the verified old copy if a conflicting edit prevents compensation', async () => {
    const initial = request('srv_jar_recovery');
    const { root, jar, backupNames } = await fixture(initial.serverId);
    await expect(
      installAndRecord({ ...initial, previous: oldJar() }, async () => {
        await writeFile(jar, 'external change');
        throw new Error('failed');
      }),
    ).rejects.toThrow(/\.platter-jar-.*\/mods\/example-1.0.0.jar/);
    expect(await readFile(jar, 'utf8')).toBe('external change');
    const backups = await backupNames();
    expect(backups).toHaveLength(1);
    const backup = path.join(path.dirname(root), backups[0]!);
    expect(await readFile(path.join(backup, 'mods', base.filename), 'utf8')).toBe('old');
    await rm(backup, { recursive: true });
  });
});

it.each([
  ['a future version', Buffer.from('{"version":2,"mods":[],"newSetting":true}')],
  [
    'malformed UTF-8',
    Buffer.concat([Buffer.from('{"note":"'), Buffer.from([255]), Buffer.from('","mods":[]}')]),
  ],
] as const)('preserves a manifest with %s', async (_case, raw) => {
  const serverId = 'srv_unsupported_manifest';
  const file = path.join(serverDataDir(serverId), '.platter/mods.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, raw);
  await expect(recordInstalledMod(serverId, oldJar())).rejects.toMatchObject({ code: 'conflict' });
  expect(await readFile(file)).toEqual(raw);
});

it('does not overwrite a damaged manifest when another install is recorded', async () => {
  const serverId = 'srv_invalid_manifest';
  const file = path.join(serverDataDir(serverId), '.platter/mods.json');
  await mkdir(path.dirname(file), { recursive: true });
  const raw = JSON.stringify({ mods: [oldJar(), { broken: true }] });
  await writeFile(file, raw);
  expect(await readModManifest(serverId)).toHaveLength(1);
  await expect(recordInstalledMod(serverId, oldJar())).rejects.toMatchObject({ code: 'conflict' });
  expect(await readFile(file, 'utf8')).toBe(raw);
});

describe('recovery across JAR and manifest writes', () => {
  it('refuses a hashless legacy file without retaining a false recovery journal', async () => {
    const id = 'srv_jar_legacy_hash';
    const { jar, backupNames } = await fixture(id);
    const record = { ...oldJar(), sha512: null, sha1: null };
    await recordInstalledMod(id, record);
    await expect(uninstallAndForget(id, record)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining(record.filename),
    });
    expect(await readFile(jar, 'utf8')).toBe('old');
    expect(await readModManifest(id)).toEqual([record]);
    expect(await backupNames()).toEqual([]);
    await rm(jar);
    await expect(uninstallAndForget(id, record)).resolves.toEqual(record);
    expect(await readModManifest(id)).toEqual([]);
  });

  it('keeps the verified backup if an external edit prevents removal', async () => {
    const id = 'srv_jar_changed_during_removal';
    const { root, jar, backupNames } = await fixture(id);
    const record = oldJar();
    await recordInstalledMod(id, record);
    const copy = streams.copyNativeJar;
    const spy = vi.spyOn(streams, 'copyNativeJar').mockImplementationOnce(async (job) => {
      const result = await copy(job);
      await writeFile(jar, 'external');
      return result;
    });
    try {
      await expect(uninstallAndForget(id, record)).rejects.toMatchObject({
        code: 'conflict',
        message: expect.stringContaining('.platter-jar-'),
      });
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(jar, 'utf8')).toBe('external');
    expect(await readModManifest(id)).toEqual([record]);
    const names = await backupNames();
    expect(names).toHaveLength(1);
    const directory = path.join(path.dirname(root), names[0]!);
    expect(await readFile(path.join(directory, 'mods', base.filename), 'utf8')).toBe('old');
    await rm(directory, { recursive: true });
  });

  it('treats an unconfirmed private backup as a retryable failure before publication', async () => {
    const id = 'srv_jar_backup_ack';
    const { jar, backupNames } = await fixture(id);
    const record = oldJar();
    await recordInstalledMod(id, record);
    const copy = streams.copyNativeJar;
    const spy = vi.spyOn(streams, 'copyNativeJar').mockImplementationOnce(async (job) => {
      await copy(job);
      throw native.nativeUnavailable();
    });
    try {
      await expect(uninstallAndForget(id, record)).rejects.toMatchObject({
        code: 'service_unavailable',
        retryable: true,
      });
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(jar, 'utf8')).toBe('old');
    expect(await readModManifest(id)).toEqual([record]);
    expect(await backupNames()).toEqual([]);
  });

  it('preserves the old copy when the manifest was published but its acknowledgement was lost', async () => {
    const initial = request('srv_jar_lost_ack');
    const { root, jar, backupNames } = await fixture(initial.serverId);
    await recordInstalledMod(initial.serverId, oldJar());
    const controller = new AbortController();
    await expect(
      installAndRecord(
        { ...initial, previous: oldJar(), signal: controller.signal },
        async (file) => {
          // Model the worker losing its output immediately after the manifest rename.
          const record = {
            ...oldJar(),
            versionId: 'v2',
            sizeBytes: file.sizeBytes,
            sha512: file.sha512,
            sha1: file.sha1,
          };
          await recordInstalledMod(initial.serverId, record, oldJar());
          controller.abort();
          throw new streams.UnconfirmedWrite('.platter/mods.json');
        },
      ),
    ).rejects.toMatchObject({ code: 'service_unavailable', retryable: false });
    expect(await readFile(jar, 'utf8')).toEqual(BODY);
    expect(await readModManifest(initial.serverId)).toMatchObject([
      { versionId: 'v2', sha512: SHA512 },
    ]);
    const names = await backupNames();
    expect(names).toHaveLength(1);
    const backup = path.join(path.dirname(root), names[0]!);
    const marker = await readFile(path.join(backup, 'operation.json'), 'utf8');
    expect(JSON.parse(marker)).toMatchObject({
      serverId: initial.serverId,
      before: { path: 'mods/' + base.filename, sha512: oldJar().sha512 },
      after: { path: 'mods/' + base.filename, sha512: SHA512 },
    });
    expect(marker).not.toContain('https://');
    expect(await readFile(path.join(backup, 'mods', base.filename), 'utf8')).toBe('old');
    await rm(backup, { recursive: true });
  });

  it('restores an uninstalled file if another writer changes the manifest before publication', async () => {
    const id = 'srv_jar_uninstall_race';
    const { root, jar, backupNames } = await fixture(id);
    const record = oldJar();
    await recordInstalledMod(id, record);
    const pathOnDisk = path.join(root, '.platter/mods.json');
    const edited = JSON.stringify({ version: 1, mods: [{ ...record, title: 'Renamed' }] });
    const write = streams.writeNativeFile;
    const spy = vi.spyOn(streams, 'writeNativeFile').mockImplementation(async (dest, ...args) => {
      if (dest.path === '.platter/mods.json') await writeFile(pathOnDisk, edited);
      return write(dest, ...args);
    });
    try {
      await expect(uninstallAndForget(id, record)).rejects.toThrow('undone');
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(pathOnDisk, 'utf8')).toBe(edited);
    expect(await readFile(jar, 'utf8')).toBe('old');
    expect(await backupNames()).toEqual([]);
  });

  it('does not replace another installation record added during a fetch', async () => {
    const id = await provision('srv_jar_conflicting_record');
    await recordInstalledMod(id, oldJar());
    for (const expected of [null, { ...oldJar(), versionId: 'another' }]) {
      await expect(recordInstalledMod(id, oldJar(), expected)).rejects.toMatchObject({
        code: 'conflict',
      });
    }
    expect(await readModManifest(id)).toMatchObject([{ versionId: 'v1' }]);
  });

  it('checks the old JAR before installing an update with a new filename', async () => {
    const initial = request('srv_jar_rename_update');
    const { root, jar, backupNames } = await fixture(initial.serverId);
    await writeFile(jar, 'manual edit');
    const fetch = vi.fn(initial.fetch);
    await expect(
      installAndRecord(
        {
          ...initial,
          fetch,
          file: { ...base, filename: 'v2.jar' },
          superseded: oldJar(),
        },
        async () => oldJar(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(path.join(root, 'mods'))).toEqual([base.filename]);
    expect(await backupNames()).toEqual([]);
  });
});
