import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type Docker from 'dockerode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelayImage } from '../relay-image.js';

const archive = Buffer.from('offline image bytes');
const info = {
  image: 'sha256:' + '1'.repeat(64),
  manifest: 'sha256:' + '2'.repeat(64),
  index: 'sha256:' + '3'.repeat(64),
  archive: 'sha256:' + createHash('sha256').update(archive).digest('hex'),
  bytes: archive.length,
};

let dir: URL;
let manager: RelayImage;
beforeEach(async () => {
  dir = pathToFileURL((await mkdtemp(join(tmpdir(), 'platter-net-'))) + '/');
  manager = new RelayImage(dir);
  await writeFile(new URL('platter-net.json', dir), JSON.stringify(info));
  await writeFile(new URL('platter-net.tar', dir), archive);
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

function engine(selected = info.image) {
  let loaded = false;
  const createContainer = vi.fn(async (options: Docker.ContainerCreateOptions) => {
    if (!loaded || selected !== options.Image)
      throw Object.assign(new Error('No such image: ' + options.Image), { statusCode: 404 });
    return { id: '4'.repeat(64) };
  });
  const loadImage = vi.fn(
    async (source: Readable, options: { quiet: boolean; abortSignal: AbortSignal }) => {
      const chunks: Buffer[] = [];
      for await (const chunk of source as AsyncIterable<Buffer>) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(archive);
      expect(options.quiet).toBe(true);
      expect(options.abortSignal.aborted).toBe(false);
      loaded = true;
      return Readable.from(['Loaded']);
    },
  );
  const docker = { createContainer, loadImage } as unknown as Docker;
  const run = (signal = new AbortController().signal) =>
    manager.create(docker, { name: 'private' }, signal);
  return {
    run,
    createContainer,
    loadImage,
    prune: () => {
      loaded = false;
    },
  };
}

describe('bundled private relay', () => {
  it.each([info.image, info.manifest, info.index])(
    'uses an immutable Docker identity, caches it and recovers from a prune (%s)',
    async (id) => {
      const e = engine(id);
      const first = await e.run();
      expect(first.ids.has(id)).toBe(true);
      expect(manager.recognizes(id)).toBe(true);
      expect(manager.recognizes('sha256:' + 'a'.repeat(64))).toBe(false);
      expect(e.loadImage).toHaveBeenCalledTimes(1);
      expect(e.createContainer.mock.calls.every(([o]) => first.ids.has(o.Image!))).toBe(true);
      e.createContainer.mockClear();
      await e.run();
      expect(e.createContainer).toHaveBeenCalledExactlyOnceWith({ name: 'private', Image: id });
      expect(e.loadImage).toHaveBeenCalledTimes(1);
      e.prune();
      await e.run();
      expect(e.loadImage).toHaveBeenCalledTimes(2);
    },
  );

  it('shares a local import and retires only the callers that cancelled', async () => {
    const e = engine();
    const aborted = new AbortController();
    const load = e.loadImage.getMockImplementation()!;
    e.loadImage.mockImplementationOnce(async (source, opts) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      aborted.abort();
      return load(source, opts);
    });
    const [first, second] = await Promise.allSettled([e.run(aborted.signal), e.run()]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(e.loadImage).toHaveBeenCalledTimes(1);
  });

  it.each([
    new Error('timeout'),
    Object.assign(new Error('No such container'), { statusCode: 404 }),
    Object.assign(new Error('No such image'), { statusCode: 500 }),
  ])('never retries an uncertain create (%s)', async (error) => {
    const e = engine();
    e.createContainer.mockRejectedValueOnce(error);
    await expect(e.run()).rejects.toBe(error);
    expect(e.loadImage).not.toHaveBeenCalled();
    expect(e.createContainer).toHaveBeenCalledOnce();
  });

  it('keeps arbitrary image tags and malformed metadata away from Docker', async () => {
    const e = engine();
    for (const bad of [
      { ...info, image: 'somewhere.example/mod:latest' },
      { ...info, manifest: 'sha256:123' },
      { ...info, bytes: 10 * 1024 * 1024 },
      { ...info, other: 1 },
    ]) {
      await writeFile(new URL('platter-net.json', dir), JSON.stringify(bad));
      await expect(e.run()).rejects.toThrow();
    }
    expect(e.createContainer).not.toHaveBeenCalled();
    expect(e.loadImage).not.toHaveBeenCalled();
  });

  it('refuses truncated, enlarged and same-size modified archives before sending bytes', async () => {
    const e = engine();
    for (const bytes of [
      archive.subarray(1),
      Buffer.concat([archive, archive]),
      Buffer.alloc(archive.length),
    ]) {
      await writeFile(new URL('platter-net.tar', dir), bytes);
      await expect(e.run()).rejects.toThrow();
    }
    expect(e.loadImage).not.toHaveBeenCalled();
  });

  it('limits daemon output and allows recovery after a failed import', async () => {
    const e = engine();
    e.loadImage.mockResolvedValueOnce(Readable.from([Buffer.alloc(65537)]));
    await expect(e.run()).rejects.toThrow();
    await e.run();
    expect(e.loadImage).toHaveBeenCalledTimes(2);
  });
});
