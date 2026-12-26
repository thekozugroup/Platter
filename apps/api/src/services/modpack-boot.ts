import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ModpackBoot } from '@platter/shared';
import type { ContainerState, LogBoot } from '../orchestration/driver.js';

// One small private checkpoint per server. A pin can move A → B → A, so
// staging replaces it even when a previous container used the same pack.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const date = z.iso.datetime();
const attempt = {
  pin: digest,
  container: z.string().min(1).max(128),
  attemptedAt: date,
  settings: digest,
};
const checkpoint = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('staged'), pin: digest }),
  z.strictObject({ state: z.literal('attempted'), ...attempt }),
  z.strictObject({
    state: z.literal('ready'),
    ...attempt,
    startedAt: z.iso.datetime({ offset: true }).max(64),
    readyAt: date,
    loader: digest.nullable(),
  }),
]);

function parse(raw: string | null) {
  if (!raw || raw.length > 1024 || Buffer.byteLength(raw) > 1024) return null;
  try {
    const value = checkpoint.safeParse(JSON.parse(raw));
    if (!value.success) return null;
    const row = value.data;
    if (row.state === 'ready' && Date.parse(row.readyAt) < Date.parse(row.attemptedAt)) return null;
    return row;
  } catch {
    return null;
  }
}

type Variables = Record<string, string>;
const fingerprint = (...values: (string | number | undefined)[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
const pin = (vars: Variables) =>
  fingerprint(
    vars['MODRINTH_MODPACK'],
    vars['MODRINTH_VERSION'],
    vars['MODRINTH_LOADER']?.toLowerCase(),
    vars['VERSION'],
  );
const settings = (vars: Variables, memoryMb: number) =>
  fingerprint(vars['JAVA_VERSION'], vars['MEMORY'] || '', memoryMb);

export function stagedPack(vars: Variables): string {
  return JSON.stringify({ state: 'staged', pin: pin(vars) });
}

export function attemptedPack(
  vars: Variables,
  memoryMb: number,
  container: string,
  at: Date,
): string {
  return JSON.stringify({
    state: 'attempted',
    pin: pin(vars),
    container,
    attemptedAt: at.toISOString(),
    settings: settings(vars, memoryMb),
  });
}

// Only accept the launcher thread and complete, known INFO messages. Ignore
// user chat, plugin prefixes, ModLauncher arguments, installer logs and lists
// of mods. Versions outside these common release forms remain unavailable.
const color = new RegExp(String.raw`\x1b\[[\d;]{0,32}m`, 'g');
const fabric =
  /^\[main\/INFO\](?: \[(Fabric|Quilt)Loader\/GameProvider\])?: Loading Minecraft (\d+(?:\.\d+){1,2}) with (Fabric|Quilt) Loader (\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/;
const forge =
  /^\[(?:main|modloading-worker-\d+)\/INFO\] \[(?:ne\.mi\.co\.|net\.minecraftforge\.common\.)ForgeMod\/FORGEMOD\]: Forge mod loading, version (\d+\.\d+\.\d+), for MC (\d+(?:\.\d+){1,2}) with MCP [\d.-]+$/;
const neo =
  /^\[(?:main|modloading-worker-\d+)\/INFO\] \[(?:ne\.ne\.ne\.co\.|net\.neoforged\.neoforge\.common\.)NeoForgeMod\/NEOFORGE-MOD\]: NeoForge mod loading, version (\d+\.\d+\.\d+(?:-beta)?), for MC (\d+(?:\.\d+){1,2})$/;

function loaderFingerprint(line: string) {
  if (line.length > 512 || (!line.includes(' Loader ') && !line.includes('Forge mod loading')))
    return;
  const text = line
    .replace(color, '')
    .replace(
      /^(?:(?:\d{4}-\d\d-\d\d[ T])?\d\d:\d\d:\d\d(?:[.,]\d{1,9})?(?:Z|[+-]\d\d:?\d\d)? )?(?:\[\d\d:\d\d:\d\d(?:[.,]\d{1,9})?\] )?/,
      '',
    );
  const f = fabric.exec(text);
  if (f && (!f[1] || f[1] === f[3])) return fingerprint(f[2], f[3]!.toLowerCase(), f[4]);
  const g = forge.exec(text);
  if (g) return fingerprint(g[2], 'forge', g[1]);
  const n = neo.exec(text);
  if (n) return fingerprint(n[2], 'neoforge', n[1]);
}

// One observation per watcher. The Docker stream supplies its inspected
// container and exact start instant out-of-band. A reconnect to another
// boot cannot borrow a loader message from an earlier one.
export class PackStartup {
  private seen?: { boot: LogBoot; loader: string };
  private ambiguous = false;
  observe(boot: LogBoot, content: string) {
    if (this.ambiguous) return;
    const loader = loaderFingerprint(content);
    if (!loader) return;
    if (this.seen && (this.seen.loader !== loader || !sameBoot(this.seen.boot, boot)))
      this.ambiguous = true;
    else this.seen = { boot, loader };
  }
  ready(boot: LogBoot) {
    const loader =
      !this.ambiguous && this.seen && sameBoot(this.seen.boot, boot) ? this.seen.loader : null;
    return { ...boot, loader };
  }
}
function sameBoot(a: LogBoot, b: LogBoot) {
  return a.id === b.id && a.startedAt === b.startedAt;
}

export type PackReady = LogBoot & { loader: string | null };
export function readyPack(raw: string | null, observed: PackReady): string | undefined {
  const row = parse(raw);
  if (row?.state !== 'attempted' || row.container !== observed.id) return;
  return JSON.stringify({
    ...row,
    state: 'ready',
    startedAt: observed.startedAt,
    readyAt: new Date().toISOString(),
    loader: observed.loader,
  });
}

export function pingBoot(state: ContainerState): LogBoot | undefined {
  if (
    state.running &&
    !state.restarting &&
    state.id &&
    state.startedAt &&
    state.minecraftResponding &&
    state.minecraftProbeSinceBoot
  )
    return { id: state.id, startedAt: state.startedAt };
}

// Last attempt and readiness are historical, including on a stopped server.
// Only compare the loader for the exact same live boot. Never return a
// version copied from a game log, a digest, or Docker identifiers.
export async function describePackBoot(
  raw: string | null,
  vars: Variables,
  memoryMb: number,
  expectedLoader: string | null,
  inspect?: () => Promise<ContainerState | null>,
): Promise<ModpackBoot> {
  const row = parse(raw);
  const unknown: ModpackBoot = {
    state: 'unknown',
    attemptedAt: null,
    readyAt: null,
    settingsChanged: null,
    loader: 'unavailable',
  };
  if (!row || row.pin !== pin(vars)) return unknown;
  if (row.state === 'staged') return { ...unknown, state: 'staged' };
  const result: ModpackBoot = {
    state: row.state,
    attemptedAt: row.attemptedAt,
    readyAt: row.state === 'ready' ? row.readyAt : null,
    settingsChanged: row.settings !== settings(vars, memoryMb),
    loader: 'unavailable',
  };
  if (
    row.state !== 'ready' ||
    !inspect ||
    !row.loader ||
    !expectedLoader ||
    !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(expectedLoader)
  )
    return result;
  const live = await inspect().catch(() => null);
  if (
    live?.running &&
    !live.restarting &&
    live.state === 'running' &&
    live.id === row.container &&
    live.startedAt === row.startedAt
  ) {
    result.loader =
      row.loader ===
      fingerprint(vars['VERSION'], vars['MODRINTH_LOADER']?.toLowerCase(), expectedLoader)
        ? 'same'
        : 'different';
  }
  return result;
}
