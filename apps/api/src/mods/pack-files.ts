import { z } from 'zod';
import {
  directModPathSchema,
  excludedModpackFilesSchema,
  modpackFileCheckSchema,
  type CheckModpackFilesRequest,
  type ModpackFileCheck,
  type ModpackBoot,
  type ServerPermission,
} from '@platter/shared';
import { nativeUnavailable, runNative } from '../lib/native.js';
import { serverDataDir } from '../lib/paths.js';
import type { PackSelection } from './modpack-catalog.js';
import { withRequiredJars } from './pack-comparison.js';

const MAX_JARS = 2048;
const MAX_BYTES = 4 * 1024 ** 3;
const MAX_SAMPLE = 30;

// Private worker protocol. The public API accepts no filenames or digests.
// Require the same limits here as in both Rust workers, including the sum.
const entry = z.object({
  path: z.string().min(10).max(205),
  expected: z.object({
    sizeBytes: z
      .number()
      .int()
      .min(1)
      .max(256 * 1024 ** 2),
    sha512: z.string().regex(/^[0-9a-f]{128}$/),
  }),
});
const planSchema = z
  .object({
    entries: z.array(entry).max(MAX_JARS),
    // An older or incompatible optional plan must not erase the required
    // check, or silently turn all the files into extras.
    knownOtherJars: z.array(directModPathSchema).max(4096).nullish().catch(null),
    loaderVersion: z
      .string()
      .max(128)
      .regex(/^[a-zA-Z0-9_.+-]+$/)
      .nullish(),
    bytes: z.number().int().min(0).max(MAX_BYTES),
    excluded: excludedModpackFilesSchema,
  })
  .refine(({ entries, bytes }) => {
    const seen = new Set<string>();
    let total = 0;
    for (const { path, expected } of entries) {
      const name = path.slice(5);
      if (
        !path.startsWith('mods/') ||
        name.startsWith('.') ||
        !name.toLowerCase().endsWith('.jar') ||
        name.includes('/') ||
        name.includes('\\') ||
        name.includes('\0') ||
        Buffer.byteLength(name) > 255
      )
        return false;
      const key = name.normalize('NFC').toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      total += expected.sizeBytes;
    }
    return bytes === total;
  });
type Plan = z.infer<typeof planSchema>;

const scanSchema = z.object({
  installerRecord: modpackFileCheckSchema.shape.installerRecord,
  extraJars: modpackFileCheckSchema.shape.extraJars.catch(null),
  complete: z.boolean(),
  hashedBytes: z.number().int().min(0).max(MAX_BYTES),
  results: z
    .array(
      z.enum(['matched', 'missing', 'size_mismatch', 'checksum_mismatch', 'unsafe', 'unchecked']),
    )
    .max(MAX_JARS),
});

function pathKey(path: string) {
  const name = path.slice(5);
  if (name.trim() !== name || Buffer.byteLength(name) > 255) return null;
  return name.normalize('NFC').toLowerCase();
}

// The archive lists optional, client-only, bundled and unverifiable JARs too.
// A partial declaration list would mislabel those files as local additions.
function inventory(plan: Plan) {
  const others = plan.knownOtherJars;
  if (!others || Buffer.byteLength(JSON.stringify(others)) > 512 * 1024) return null;
  const known = new Set<string>();
  for (const path of [...plan.entries.map((entry) => entry.path), ...others]) {
    const key = pathKey(path);
    if (!key || known.has(key)) return null;
    known.add(key);
  }
  return { known, others };
}

function checkedExtras(report: ModpackFileCheck['extraJars'], known: Set<string>) {
  if (!report) return null;
  for (const path of report.paths) {
    const key = pathKey(path);
    if (!key || known.has(key)) return null;
    known.add(key);
  }
  return report;
}

async function scan(
  serverId: string,
  input: CheckModpackFilesRequest,
  plan: Plan,
  signal: AbortSignal,
) {
  const listing = input.includeExtraJars ? inventory(plan) : null;
  // Even a release with no comparable JARs can have an installer record.
  const request = JSON.stringify({
    op: 'checkpackjars',
    versionId: input.expectedVersion,
    root: serverDataDir(serverId),
    ...(listing && { knownOtherJars: listing.others }),
    entries: plan.entries,
  });
  if (Buffer.byteLength(request) > 2 * 1024 ** 2) throw nativeUnavailable();
  const result = await runNative('platter-storage', [request], scanSchema, {
    signal,
    // Match packjars.rs. Reserve two seconds for rechecks plus ten for
    // process startup and shutdown. The outer 180s review deadline still wins.
    timeoutMs:
      12_000 +
      (listing ? 2_000 : 0) +
      1_000 * Math.max(23, Math.ceil(plan.bytes / (48 * 1024 ** 2))),
    maxBuffer: 128 * 1024,
  });
  if (result.results.length !== plan.entries.length || result.hashedBytes > plan.bytes)
    throw nativeUnavailable();
  return { ...result, extraJars: listing ? checkedExtras(result.extraJars, listing.known) : null };
}

function group(): ModpackFileCheck['missing'] {
  return { count: 0, paths: [] };
}

export function checkRequiredMods(
  serverId: string,
  selection: PackSelection,
  input: CheckModpackFilesRequest,
  signal: AbortSignal,
  assertCurrent: (signal: AbortSignal) => Promise<ReadonlySet<ServerPermission>>,
  readBoot: (loaderVersion: string | null, readLogs: boolean) => Promise<ModpackBoot>,
): Promise<ModpackFileCheck> {
  return withRequiredJars(
    serverId,
    selection,
    input,
    signal,
    planSchema,
    async (plan, combined) => {
      // A slow download can outlive a pin change or a permission grant.
      const before = await assertCurrent(combined);
      const disk = await scan(serverId, input, plan, combined);
      const boot = await readBoot(plan.loaderVersion ?? null, before.has('console.read'));
      const after = await assertCurrent(combined);
      if (!after.has('console.read')) boot.loader = 'unavailable';
      const issues = { missing: group(), changed: group(), unsafe: group(), unchecked: group() };
      let matched = 0;
      let hashed = 0;
      for (const [index, result] of disk.results.entries()) {
        const { path, expected } = plan.entries[index]!;
        if (result === 'matched' || result === 'checksum_mismatch') hashed += expected.sizeBytes;
        if (result === 'matched') {
          matched++;
          continue;
        }
        const group =
          result === 'checksum_mismatch' || result === 'size_mismatch'
            ? issues.changed
            : issues[result];
        group.count++;
        if (group.count <= MAX_SAMPLE) group.paths.push(path);
      }
      if (hashed > disk.hashedBytes) throw nativeUnavailable();
      const { excluded } = plan;
      return {
        checkedAt: new Date().toISOString(),
        projectId: input.projectId,
        versionId: input.expectedVersion,
        installerRecord: disk.installerRecord,
        ...(input.includeExtraJars && { extraJars: disk.extraJars }),
        boot,
        complete:
          plan.entries.length > 0 &&
          disk.complete &&
          issues.unchecked.count === 0 &&
          issues.unsafe.count === 0 &&
          !excluded.unverifiable &&
          !excluded.overridden,
        expected: plan.entries.length,
        matched,
        hashedBytes: disk.hashedBytes,
        ...issues,
        excluded,
      };
    },
  );
}
