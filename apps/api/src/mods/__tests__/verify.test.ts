import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { serverDataDir } from '../../lib/paths.js';
import { type InstalledMod } from '../resolve.js';
import { verifyInstalledJars } from '../verify.js';

function installed(name: string, bytes: string): InstalledMod {
  return {
    source: 'modrinth',
    projectId: name,
    versionId: 'v1',
    slug: name,
    title: name,
    versionNumber: '1',
    filename: name + '.jar',
    target: 'mods',
    sizeBytes: Buffer.byteLength(bytes),
    sha512: createHash('sha512').update(bytes).digest('hex'),
    sha1: createHash('sha1').update(bytes).digest('hex'),
    gameVersions: [],
    loaders: [],
    publishedAt: null,
    installedAt: new Date().toISOString(),
    installedById: null,
    installedByName: null,
    proposalId: null,
  };
}

describe('verification before resuming a mod install', () => {
  it('names the broken dependency on a retry without editing any JARs', async () => {
    const id = 'srv_verify_retry';
    const root = serverDataDir(id);
    const mods = path.join(root, 'mods');
    const a = installed('first', '1');
    const b = installed('second', 'old');
    const target = path.join(mods, b.filename);
    const verify = () => verifyInstalledJars(id, [a, b]);
    await mkdir(mods, { recursive: true });
    await writeFile(path.join(mods, a.filename), '1');
    await writeFile(target, 'old');
    await verify();
    await writeFile(target, 'new');
    await expect(verify()).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('mods/second.jar'),
    });
    expect(await readFile(target, 'utf8')).toBe('new');
    await rm(target);
    await expect(verify()).rejects.toMatchObject({ code: 'conflict' });
    expect(await readdir(mods)).toEqual([a.filename]);
    const outside = path.join(root, 'outside');
    await writeFile(outside, 'old');
    await symlink(outside, target);
    await expect(verify()).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(outside, 'utf8')).toBe('old');
  });

  it('refuses bad claims, duplicate owners and unbounded or cancelled jobs', async () => {
    const id = 'srv_verify_limits';
    const mod = installed('a', 'abc');
    await verifyInstalledJars(id, []);
    for (const changes of [
      { sha512: null, sha1: null },
      { sha512: '?' },
      { sizeBytes: 0 },
      { sizeBytes: 256 * 1024 * 1024 + 1 },
    ]) {
      await expect(verifyInstalledJars(id, [{ ...mod, ...changes }])).rejects.toMatchObject({
        code: 'conflict',
      });
    }
    await expect(verifyInstalledJars(id, [{ ...mod, filename: '../a.jar' }])).rejects.toMatchObject(
      { code: 'bad_request' },
    );
    await expect(verifyInstalledJars(id, [mod, installed('A', 'def')])).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(verifyInstalledJars(id, Array(65).fill(mod))).rejects.toThrow(/64-project/);
    await expect(verifyInstalledJars(id, [mod], AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(readdir(serverDataDir(id))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
