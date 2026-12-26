import { PlatterError } from '@platter/shared';
import { z } from 'zod';
import { runNative } from '../lib/native.js';
import { serverDataDir } from '../lib/paths.js';
import { workerPool } from '../lib/worker-pool.js';
import { MAX_MOD_FILE_BYTES, safeModFilename } from './install.js';
import { installedModSchema, modKey, type InstalledMod } from './resolve.js';

const checks = workerPool(2, 8, 'Too many JAR checks are pending. Try again shortly.');
const resultSchema = z.discriminatedUnion('verified', [
  z.object({ verified: z.literal(true) }).strict(),
  z.object({ verified: z.literal(false), index: z.number().int().nonnegative() }).strict(),
]);

/** A matching version ID does not establish that the JAR still exists.
 * The caller checks the plan against the current manifest under the server
 * lock. Verify those records in one read-only pass before writing any files. */
export async function verifyInstalledJars(
  serverId: string,
  entries: readonly InstalledMod[],
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!entries.length) return;
  if (entries.length > 64)
    throw new PlatterError('conflict', 'The plan exceeds the 64-project dependency limit.');

  const projects = new Set<string>();
  const paths = new Set<string>();
  const invalid = () =>
    new PlatterError('conflict', 'Check .platter/mods.json for invalid or duplicate JAR records.');
  const files = entries.map((entry) => {
    const parsed = installedModSchema.safeParse(entry);
    if (!parsed.success) throw invalid();
    const { source, projectId, versionId, filename, target, sizeBytes, sha512, sha1 } = parsed.data;
    const key = modKey(source, projectId);
    const path = target + '/' + filename;
    const normalized = path.normalize('NFC').toLowerCase();
    if (
      !projectId ||
      !versionId ||
      projects.has(key) ||
      paths.has(normalized) ||
      safeModFilename(filename) !== filename ||
      sizeBytes <= 0 ||
      sizeBytes > MAX_MOD_FILE_BYTES ||
      (!sha512 && !sha1) ||
      (sha512 !== null && !/^[a-f0-9]{128}$/i.test(sha512)) ||
      (sha1 !== null && !/^[a-f0-9]{40}$/i.test(sha1))
    )
      throw invalid();
    projects.add(key);
    paths.add(normalized);
    return { path, expected: { sizeBytes, sha512, sha1 } };
  });

  const result = await checks(
    () =>
      runNative(
        'platter-storage',
        [JSON.stringify({ op: 'verifyjar', root: serverDataDir(serverId), entries: files })],
        resultSchema,
        { timeoutMs: 120_000, signal },
      ),
    signal,
  );
  if (!result.verified) {
    const path = files[result.index]?.path ?? 'An installed JAR';
    throw new PlatterError(
      'conflict',
      path +
        ' is missing, unsafe or no longer matches its installation record. Check the file before retrying.',
    );
  }
}
