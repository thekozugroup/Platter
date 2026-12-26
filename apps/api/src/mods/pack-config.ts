import { z } from 'zod';
import {
  MAX_PACK_COMPARISON_BYTES,
  modpackConfigCheckSchema,
  type ModpackConfigCheck,
} from '@platter/shared';
import { nativeUnavailable, runNative } from '../lib/native.js';
import { serverDataDir } from '../lib/paths.js';

// Only verified override fingerprints may cross this boundary. Never accept a
// file name, digest or server root from the public comparison request.
const fingerprint = z.strictObject({
  size: z.number().int().min(0).max(MAX_PACK_COMPARISON_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const entry = z.strictObject({
  path: z.string().min(1).max(352),
  current: fingerprint.optional(),
  target: fingerprint.optional(),
});
const MAX_PLAN = 512 * 1024;

function validConfigPath(path: string) {
  const parts = path.split('/');
  return (
    (parts[0] === 'config' || parts[0] === 'defaultconfigs') &&
    parts.length >= 2 &&
    parts.length <= 16 &&
    Buffer.byteLength(path) <= 352 &&
    !/[\\:\p{Cc}\p{Cs}\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/u.test(path) &&
    parts.every(
      (part) =>
        part.length > 0 &&
        !part.startsWith('.') &&
        !part.endsWith('.') &&
        part.trim() === part &&
        Buffer.byteLength(part) <= 255,
    )
  );
}

export const configPlanSchema = z
  .strictObject({
    entries: z.array(entry).max(512),
    omitted: z.number().int().min(0).max(8192),
  })
  .refine(({ entries, omitted }) => {
    if (entries.length + omitted > 8192) return false;
    // Check aliases on case-insensitive filesystems without rewriting the
    // actual bytes that either archive supplied.
    const names = new Set<string>();
    const parents = new Set<string>();
    let currentBytes = 0;
    let targetBytes = 0;
    for (const { path, current, target } of entries) {
      if ((!current && !target) || !validConfigPath(path)) return false;
      const name = path.normalize('NFC').toLowerCase();
      if (names.has(name) || parents.has(name)) return false;
      names.add(name);
      for (let end = name.indexOf('/'); end !== -1; end = name.indexOf('/', end + 1)) {
        const parent = name.slice(0, end);
        if (names.has(parent)) return false;
        parents.add(parent);
      }
      currentBytes += current?.size ?? 0;
      targetBytes += target?.size ?? 0;
    }
    return currentBytes <= MAX_PACK_COMPARISON_BYTES && targetBytes <= MAX_PACK_COMPARISON_BYTES;
  });

type Plan = z.infer<typeof configPlanSchema>;
const resultSchema = modpackConfigCheckSchema.omit({ checkedAt: true });
const groups = [
  'missing',
  'conflicts',
  'modified',
  'removedModified',
  'unsafe',
  'unchecked',
] as const;

// Reject unrelated names even if a worker returns valid JSON with plausible
// counts. Findings never include local-only file names, bytes or hashes.
function checkFindings(plan: Plan, result: z.infer<typeof resultSchema>) {
  const entries = new Map(plan.entries.map((row) => [row.path, row]));
  const seen = new Set<string>();
  let total = result.matchedCurrent + result.matchedTarget + result.pending;
  for (const group of groups) {
    const { count, paths } = result[group];
    total += count;
    if (paths.length !== Math.min(count, 30)) throw nativeUnavailable();
    for (const path of paths) {
      const row = entries.get(path);
      if (!row || seen.has(path)) throw nativeUnavailable();
      seen.add(path);
      if (
        (group === 'missing' && !row.current) ||
        (group === 'conflicts' && row.current) ||
        (group === 'modified' && (!row.current || !row.target)) ||
        (group === 'removedModified' && row.target)
      )
        throw nativeUnavailable();
    }
  }
  const complete = !result.omitted && !result.unsafe.count && !result.unchecked.count;
  if (total !== entries.size || result.omitted !== plan.omitted || complete !== result.complete)
    throw nativeUnavailable();
}

export async function checkLocalConfig(
  serverId: string,
  plan: Plan,
  signal: AbortSignal,
): Promise<ModpackConfigCheck> {
  const request = JSON.stringify({ op: 'checkPackConfig', root: serverDataDir(serverId), plan });
  if (Buffer.byteLength(request) > MAX_PLAN + 64 * 1024) throw nativeUnavailable();
  const result = await runNative('platter-storage', [request], resultSchema, {
    signal,
    timeoutMs: 16_000,
    maxBuffer: 256 * 1024,
  });
  checkFindings(plan, result);
  return { ...result, checkedAt: new Date().toISOString() };
}
