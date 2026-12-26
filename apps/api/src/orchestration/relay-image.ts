import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { z } from 'zod';

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const record = z.strictObject({
  image: digest,
  manifest: digest,
  index: digest,
  bytes: z
    .number()
    .int()
    .positive()
    .max(9 * 1024 * 1024),
  archive: digest,
});

async function readFile(url: URL, max: number) {
  const handle = await open(url, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > max) throw Error('Invalid relay asset.');
    const bytes = Buffer.alloc(stat.size);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) throw Error('Incomplete relay asset.');
      used += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/** The panel image contains a deterministic, untagged local Docker archive
 * with only platter-net. No registry, host files or server settings can
 * provide an image name. Docker's classic and containerd stores can return
 * different IDs, so accept only digests in this build's metadata. */
export class RelayImage {
  private readonly loading = new WeakMap<Docker, Promise<void>>();
  private readonly preferred = new WeakMap<Docker, string>();
  private metadata?: z.infer<typeof record>;

  constructor(private readonly root: URL) {}

  /** Check a late create acknowledgement against the same trusted local build. */
  recognizes(id: string): boolean {
    const info = this.metadata;
    return !!info && (id === info.image || id === info.manifest || id === info.index);
  }

  private async load(docker: Docker, info: z.infer<typeof record>) {
    const bytes = await readFile(new URL('platter-net.tar', this.root), info.bytes);
    if (
      bytes.length !== info.bytes ||
      'sha256:' + createHash('sha256').update(bytes).digest('hex') !== info.archive
    )
      throw Error('Invalid private relay image.');
    // A shared import outlives an individual caller. It has its own short
    // timeout and never receives a game ID or any credentials.
    const signal = AbortSignal.timeout(10_000);
    const source = Readable.from([bytes], { objectMode: false });
    const output = await docker.loadImage(source, { quiet: true, abortSignal: signal });
    let total = 0;
    for await (const chunk of output as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > 64 * 1024) throw Error('Excessive Docker output.');
    }
  }

  private async ensure(docker: Docker, info: z.infer<typeof record>) {
    let pending = this.loading.get(docker);
    if (!pending) {
      pending = this.load(docker, info).finally(() => this.loading.delete(docker));
      this.loading.set(docker, pending);
    }
    await pending;
  }

  async create(docker: Docker, options: Docker.ContainerCreateOptions, signal: AbortSignal) {
    signal.throwIfAborted();
    const info = (this.metadata ??= record.parse(
      JSON.parse((await readFile(new URL('platter-net.json', this.root), 2048)).toString('utf8')),
    ));
    const ids = new Set([
      this.preferred.get(docker) ?? info.image,
      info.image,
      info.manifest,
      info.index,
    ]);
    // createContainer never pulls. Only a definitive missing-image response
    // permits an import or a different digest. Never retry an uncertain create.
    const tryCreate = async () => {
      for (const id of ids) {
        signal.throwIfAborted();
        try {
          const helper = await docker.createContainer({ ...options, Image: id });
          this.preferred.set(docker, id);
          return { helper, ids };
        } catch (error) {
          if (!missingImage(error)) throw error;
        }
      }
      return null;
    };
    const existing = await tryCreate();
    if (existing) return existing;
    signal.throwIfAborted();
    await this.ensure(docker, info);
    const created = await tryCreate();
    if (!created) throw Error('Private relay image was not loaded.');
    return created;
  }
}

function missingImage(error: unknown) {
  if (!(error instanceof Error) || !('statusCode' in error) || error.statusCode !== 404)
    return false;
  return /no such image|image .*not found/i.test(error.message);
}

export const relayImage = new RelayImage(new URL('../../../../target/release/', import.meta.url));
