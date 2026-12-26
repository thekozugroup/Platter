import { randomUUID } from 'node:crypto';
import { lstat, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../config.js';

import { launchRoot } from '../lib/storage.js';
import { withTimeout } from '../lib/async.js';

// A named volume can make the panel and game read different worlds at the same
// path. Ask this daemon to find a fresh random file inside the server root.
export type MountCheck =
  | { ok: true; skipped: false; identity: string }
  | { ok: true; skipped: true; reason: string }
  | { ok: false; skipped: false; reason: string; remedy: string };

// VFS and cold network-backed data roots can spend minutes materializing
// the image. The driver gives callers a separate short deadline and shares
// the in-flight check until Docker has finished creating and cleaning it up.
const CREATE_MS = 240_000;
const PROBE_MS = 15_000;
const LIMIT_MESSAGE = 'Docker did not finish checking the server directory in time.';

const probeDir = path.join(config.serversDir, '.platter-mount-probe');

// Checking cached proof needs just two metadata reads. Changed timestamps
// are normal when games or checks add files. Never follow a replacement link.
export async function sameMount(identity: string): Promise<boolean> {
  try {
    const parent = await lstat(config.serversDir, { bigint: true });
    if (!parent.isDirectory()) return false;
    const probe = await lstat(probeDir, { bigint: true });
    return (
      probe.isDirectory() &&
      parent.dev === probe.dev &&
      identity === [parent.dev, parent.ino, probe.ino].join(':')
    );
  } catch {
    return false;
  }
}

export async function verifyDataMount(
  docker: {
    createContainer: (options: unknown) => Promise<{
      start: () => Promise<unknown>;
      wait: () => Promise<{ StatusCode: number }>;
      remove: (options?: unknown) => Promise<unknown>;
    }>;
  },
  image: string,
  log?: FastifyBaseLogger,
): Promise<MountCheck> {
  const token = randomUUID();
  const dir = probeDir;
  const file = path.join(dir, token);

  const identity = await launchRoot(dir, true);
  await writeFile(file, token, { flag: 'wx' });

  try {
    // Skip the image's entrypoint. It would apply migrations inside the probe.
    const creating = docker.createContainer({
      Image: image,
      Entrypoint: ['/usr/bin/test'],
      Cmd: ['-f', '/platter-probe/' + token],
      HostConfig: {
        // Expose just the random marker. Mounts (unlike Binds) cannot
        // create a missing source directory on an unrelated remote host.
        Mounts: [{ Type: 'bind', Source: dir, Target: '/platter-probe', ReadOnly: true }],
        AutoRemove: false,
        NetworkMode: 'none',
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
      },
      Labels: { 'sh.platter.probe': 'mount' },
    });

    const cleanup = (container: Awaited<typeof creating>) =>
      withTimeout(container.remove({ force: true, v: true }), PROBE_MS, LIMIT_MESSAGE).catch(
        (err: unknown) => log?.warn({ err }, 'could not remove the data mount probe'),
      );
    const container = await withTimeout(creating, CREATE_MS, LIMIT_MESSAGE).catch(
      (err: unknown) => {
        // The daemon can still complete a timed-out create. Reap a late container, too.
        void creating.then(cleanup, () => undefined);
        throw err;
      },
    );
    try {
      await withTimeout(container.start(), PROBE_MS, LIMIT_MESSAGE);
      const { StatusCode } = await withTimeout(container.wait(), PROBE_MS, LIMIT_MESSAGE);
      if (StatusCode === 0) return { ok: true, skipped: false, identity };

      return {
        ok: false,
        skipped: false,
        reason:
          `The Docker daemon does not see ${config.serversDir} as the directory Platter writes ` +
          `to. A file written there was not visible through a bind mount of the same path.`,
        remedy:
          `Platter's data directory must be a host directory mounted at the same absolute ` +
          `path inside the container, so that PLATTER_DATA_DIR means one directory to both ` +
          `Platter and the daemon. Set PLATTER_DATA_DIR in .env and mount it as ` +
          `"\${PLATTER_DATA_DIR}:\${PLATTER_DATA_DIR}". A named volume cannot satisfy this.`,
      };
    } finally {
      await cleanup(container);
    }
  } catch (error) {
    /*
     * An unreachable daemon is not a failed mount. Saying so would turn every socket
     * permission problem into a misleading story about paths, so this reports honestly that
     * the check could not run and lets the driver's own errors speak.
     */
    log?.warn({ err: error }, 'could not run the data mount check');
    return {
      ok: true,
      skipped: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (await sameMount(identity)) await rm(file, { force: true }).catch(() => undefined);
  }
}
