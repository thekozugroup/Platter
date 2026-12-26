import { LIMITS } from '@platter/shared';
import { z } from 'zod';
import { nativeUnavailable, runNative } from '../lib/native.js';
import { workerPool } from '../lib/worker-pool.js';
import type { DriverLogLine } from '../orchestration/driver.js';

// Log text is untrusted. The native worker identifies a line and a fixed
// category. All guidance returned by the REST API comes from this table.
const guidance = {
  eula_not_accepted: [
    'Minecraft needs a license decision',
    'Read the Minecraft EULA and decide whether you agree before starting this server.',
  ],
  port_in_use: [
    'The port is already in use',
    'Check the assigned ports in Network and look for another game using the same address. Confirm which server owns the port before changing it.',
  ],
  bind_failed: [
    'The game could not open its port',
    'Check the game’s bind address and assigned ports. An unavailable address or a port conflict can cause this message.',
  ],
  jvm_out_of_memory: [
    'Java reported a memory error',
    'Check the surrounding lines for heap, native memory or thread limits. Compare the Java heap with the server memory limit and leave room for Java itself.',
  ],
  invalid_heap: [
    'Java rejected a heap setting',
    'Review the heap override and extra JVM options. Remove conflicting size flags, or clear the override to let Platter size the heap.',
  ],
  unsupported_java_version: [
    'A Java class could not load',
    'Check the runtime, loader and mod requirements together. An older loader can reject a new class even when the runtime supports it.',
  ],
  mod_dependency_conflict: [
    'Mods have incompatible requirements',
    'Read the nearby loader messages for missing dependencies and version conflicts. Check that the mods target the same Minecraft version and loader.',
  ],
  modpack_install_failed: [
    'The pack installer reported a failure',
    'Check the first installer error for a failed download, a missing version or a file conflict. Confirm the configured release in Mods before retrying.',
  ],
  disk_full: [
    'A write ran out of space',
    'Check free space and available inodes on the game host, including its temporary storage. Protect current saves before moving files.',
  ],
  permission_denied: [
    'The game was denied access',
    'Check the path in the console and the account running the container. Verify its access to the mounted game folder.',
  ],
  save_locked: [
    'The save is locked',
    'Check for another process using this world. Keep the lock file in place while any game might be writing to the save.',
  ],
  world_read_failed: [
    'Minecraft could not read world data',
    'Keep a copy of the current files. Check the world folder, file access and game version. A read failure alone cannot establish corruption.',
  ],
  server_start_failed: [
    'The game reported a startup failure',
    'Check the first error before the shutdown message and review any settings changed since the previous successful start.',
  ],
  exception_thrown: [
    'Java reported an exception',
    'Read the surrounding stack trace for the first error and the affected component. An exception can be recoverable.',
  ],
} as const;

const output = z
  .object({
    findings: z
      .array(
        z
          .object({
            code: z.enum(Object.keys(guidance) as (keyof typeof guidance)[]),
            line: z.number().int().min(0).max(499),
            java: z.number().int().min(5).max(50).optional(),
          })
          .strict(),
      )
      .max(16),
  })
  .strict();

const jobs = workerPool(4, 8, 'Too many log checks are in progress.');
const MAX_INPUT = 4 * 1024 * 1024;

// Preserve original indexes even when excluding a wrapped or oversized
// line. Clipping could turn a quote or a prefix into a false match.
export async function analyzeLogs(game: string, lines: DriverLogLine[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (lines.length > 500 || !/^[a-z][a-z0-9-]{1,63}$/.test(game)) throw nativeUnavailable();
  const frame = new Array<string>(lines.length).fill('');
  let bytes = 256 + lines.length * 3;
  let skipped = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = lines[i]!;
    if (
      row.wrapped ||
      row.incomplete ||
      row.content.length > LIMITS.maxConsoleLineLength ||
      !Number.isFinite(row.timestamp.getTime())
    ) {
      skipped++;
      continue;
    }
    const cost = Buffer.byteLength(JSON.stringify(row.content));
    if (cost + bytes > MAX_INPUT || Buffer.byteLength(row.content) > 8192) {
      skipped++;
      continue;
    }
    frame[i] = row.content;
    bytes += cost;
  }
  if (skipped === frame.length) return { findings: [], skipped };
  const result = await jobs(
    () =>
      runNative('platter-diagnostics', [JSON.stringify({ game, lines: frame })], output, {
        timeoutMs: 2000,
        maxBuffer: 8192,
        signal,
      }),
    signal,
  );
  signal.throwIfAborted();
  const seen = new Set<string>();
  let previous = lines.length;
  const findings = result.findings.map(({ code, line, java }) => {
    if (
      line >= previous ||
      !frame[line] ||
      seen.has(code) ||
      (java !== undefined && code !== 'unsupported_java_version')
    )
      throw nativeUnavailable();
    seen.add(code);
    previous = line;
    const [title, advice] = guidance[code];
    const detail =
      java === undefined ? advice : `The class format corresponds to Java ${java}. ${advice}`;
    return { line, code, title, detail };
  });
  return { findings, skipped };
}
