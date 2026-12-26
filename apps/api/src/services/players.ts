import type { Node as NodeRow, Server as ServerRow } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { PlatterError, type Blueprint } from '@platter/shared';
import { z } from 'zod';
import { runNative } from '../lib/native.js';
import { workerPool } from '../lib/worker-pool.js';
import { prisma, writeTransaction } from '../db.js';
import { withTimeout } from '../lib/async.js';
import { notFound } from '../lib/errors.js';
import { getLogHub } from '../orchestration/log-buffer.js';
import { getDriverForNode } from '../orchestration/registry.js';
import {
  parseTps,
  readMinecraftHealth,
  type HealthUnavailableReason,
  type MinecraftHealth,
} from '../minecraft/health.js';
import {
  assertIpAddress,
  assertPlayerName,
  assertReason,
  compilePlayerSignals,
  MAX_TRACKED_PLAYERS,
  isValidPlayerName,
  looksLikeFailure,
  matchPlayerEvent,
  parseBanlistOutput,
  parseListOutput,
  parseWhitelistOutput,
  playerCommands,
  type BanEntry,
  type CompiledPlayerSignals,
  type PlayerEvent,
} from '../minecraft/players.js';
import { PropertiesFile, readServerProperties } from '../minecraft/properties.js';
import { minecraftSupportsQuery, minecraftSupportsRcon } from '../blueprints/index.js';
import { panelOnlyAddress, panelUsesBridge, remoteDaemon } from '../net/host.js';
import { tryQueryBasic, tryQueryFull } from '../minecraft/query.js';
import {
  closeAllRcon,
  closeRcon,
  rconCommand,
  rconError,
  rconFailureOf,
  type RconEndpoint,
  type RconFailure,
} from '../minecraft/rcon.js';
import { getBlueprint } from './blueprints.js';
import { serverDataDir } from '../lib/paths.js';

/**
 * Who is on a server, who has been, and the administration commands that change that.
 *
 * Two independent sources feed this, because either one can be switched off:
 *
 * - **RCON** answers "who is online right now" exactly, and is the only way to kick, ban,
 *   op or edit the whitelist without attaching to the container.
 * - **The console log** yields joins and leaves from the blueprint's patterns. It works
 *   with RCON disabled, it works on games that have no RCON at all, and it is what makes
 *   playtime and "first seen" possible — RCON can only ever answer about *now*.
 *
 * Sessions are persisted, so a Platter restart does not reset every player's history.
 */

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/**
 * The roster lives in `Setting`, one JSON row per server.
 *
 * There is no player table in `prisma/schema.prisma`. This is a deliberate stand-in and
 * not a good long-term home — a real `PlayerSession` model would make "who was on at 9pm
 * last Tuesday" a query rather than an impossibility — but it is durable, it is portable
 * to Postgres unchanged, and it needs no schema change to ship. Flagged in the handover.
 */
const SETTING_PREFIX = 'players.';

/**
 * Joins arrive in bursts when a server opens. Writing the row per event would be dozens of
 * writes in a second for information nobody reads in real time.
 */
const FLUSH_DEBOUNCE_MS = 2_000;

/** How often the tracker set is reconciled against which servers are actually running. */
const DEFAULT_SYNC_INTERVAL_MS = 15_000;
const MIN_SYNC_INTERVAL_MS = 1_000;

/** The player list is polled by a UI; a slow query must not hold the request open. */
const QUERY_TIMEOUT_MS = 1_500;

interface StoredPlayer {
  name: string;
  /** Epoch milliseconds. Stored as numbers so the blob stays compact and cheap to parse. */
  firstSeen: number;
  lastSeen: number;
  sessions: number;
  /** Closed sessions only; a session in progress is added at read time. */
  playtimeMs: number;
  /** Set while the player is online, so a mid-session restart does not lose the time. */
  onlineSince: number | null;
}

type Roster = Map<string, StoredPlayer>;

function settingKey(serverId: string): string {
  return `${SETTING_PREFIX}${serverId}`;
}

function toStoredPlayer(value: unknown): StoredPlayer | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const name = record['name'];
  if (typeof name !== 'string' || name.length === 0) return null;

  const number = (key: string, fallback: number): number => {
    const raw = record[key];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
  };
  const date = (key: string) => {
    const value = number(key, 0);
    return value <= 8_640_000_000_000_000 ? value : 0;
  };

  return {
    name,
    firstSeen: date('firstSeen'),
    lastSeen: date('lastSeen'),
    sessions: Math.trunc(number('sessions', 0)),
    playtimeMs: number('playtimeMs', 0),
    onlineSince: date('onlineSince') || null,
  };
}

async function loadRoster(server: ServerRow) {
  const serverId = server.id;
  const row = await prisma.setting.findUnique({ where: { key: settingKey(serverId) } });
  const roster: Roster = new Map();
  const snapshot = { roster, original: row?.value ?? null };
  if (!row) return snapshot;

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    // A corrupted blob costs history, not availability. Losing the row is better than
    // failing every player request until someone edits the database by hand.
    return snapshot;
  }
  if (!Array.isArray(parsed)) return snapshot;

  for (const item of parsed) {
    const player = toStoredPlayer(item);
    if (!player || (server.blueprintKey === 'minecraft-java' && !isValidPlayerName(player.name)))
      continue;
    // A panel restart does not end an ongoing game session. A newer game boot does.
    // Ignore stale starts without guessing an end time or rewriting history on read.
    if (
      player.onlineSince !== null &&
      (server.blueprintKey === 'valheim' ||
        server.suspended ||
        (server.status !== 'running' && server.status !== 'starting') ||
        (server.startedAt && player.onlineSince < server.startedAt.getTime()))
    ) {
      player.onlineSince = null;
    }
    roster.set(player.name.toLowerCase(), player);
  }
  // Older builds allowed unbounded join-only history, even on disk.
  trim(roster);
  return snapshot;
}

/** Keep the most recent active sessions ahead of offline history. */
function trim(roster: Roster): void {
  if (roster.size <= MAX_TRACKED_PLAYERS) return;
  const candidates = [...roster.entries()].sort(
    ([, a], [, b]) =>
      Number(a.onlineSince !== null) - Number(b.onlineSince !== null) || a.lastSeen - b.lastSeen,
  );

  for (const [key] of candidates.slice(0, roster.size - MAX_TRACKED_PLAYERS)) {
    roster.delete(key);
  }
}

async function saveRoster(
  serverId: string,
  roster: Roster,
  db: Pick<typeof prisma, 'setting'> = prisma,
): Promise<void> {
  trim(roster);
  const value = JSON.stringify([...roster.values()]);
  await db.setting.upsert({
    where: { key: settingKey(serverId) },
    create: { key: settingKey(serverId), value },
    update: { value },
  });
}

// ---------------------------------------------------------------------------
// Session bookkeeping
// ---------------------------------------------------------------------------

function openSession(roster: Roster, name: string, now: number): boolean {
  const key = name.toLowerCase();
  const existing = roster.get(key);
  if (existing) {
    existing.lastSeen = now;
    // Already open: a duplicate join line (a reconnect the log recorded twice, or a
    // reconciliation catching up) must not restart the clock and lose the elapsed time.
    if (existing.onlineSince !== null) return false;
    existing.onlineSince = now;
    existing.sessions += 1;
    return true;
  }

  roster.set(key, {
    name,
    firstSeen: now,
    lastSeen: now,
    sessions: 1,
    playtimeMs: 0,
    onlineSince: now,
  });
  return true;
}

function closeSession(roster: Roster, name: string, now: number): boolean {
  const player = roster.get(name.toLowerCase());
  if (!player) return false;
  player.lastSeen = now;
  if (player.onlineSince === null) return false;
  // Guarded against a clock that moved backwards (NTP, a suspended host): a negative
  // duration would silently subtract from a real total.
  player.playtimeMs += Math.max(0, now - player.onlineSince);
  player.onlineSince = null;
  return true;
}

// Apply the same event ordering and bounds to Java and display names.
// For games with no leave event, record only the sighting.
function observePlayer(
  roster: Roster,
  event: PlayerEvent,
  at: number,
  sightingsOnly: boolean,
): boolean {
  const key = event.name.toLowerCase();
  const player = roster.get(key);
  if (player && at < player.lastSeen) return false;
  if (event.kind === 'leave') {
    if (!player || player.onlineSince === null) return false;
    return closeSession(roster, event.name, at);
  }
  if (!player && roster.size >= MAX_TRACKED_PLAYERS) {
    // Drop the oldest offline sighting, never an open session. Bound even a
    // burst of join-only output between debounced writes.
    let oldest: StoredPlayer | undefined;
    for (const candidate of roster.values()) {
      if (candidate.onlineSince === null && (!oldest || candidate.lastSeen < oldest.lastSeen))
        oldest = candidate;
    }
    if (!oldest) return false;
    roster.delete(oldest.name.toLowerCase());
  }
  if (sightingsOnly) {
    if (player) player.lastSeen = at;
    else
      roster.set(key, {
        name: event.name,
        firstSeen: at,
        lastSeen: at,
        sessions: 0,
        playtimeMs: 0,
        onlineSince: null,
      });
    return true;
  }
  if (player && player.onlineSince !== null) return false;
  return openSession(roster, event.name, at);
}

function closeAllSessions(roster: Roster, now: number): boolean {
  let changed = false;
  for (const player of roster.values()) {
    if (player.onlineSince === null) continue;
    player.playtimeMs += Math.max(0, now - player.onlineSince);
    player.onlineSince = null;
    player.lastSeen = now;
    changed = true;
  }
  return changed;
}

/**
 * Makes the roster agree with an online list from RCON or query.
 *
 * This is what repairs the log-derived view. A join line lost to a log rotation, or a
 * player who connected while Platter was restarting, shows up here and gets a session
 * opened; a leave line that never arrived gets one closed.
 *
 * `complete` is not decoration. Both sources truncate long name lists — Minecraft's `list`
 * caps its output and the query protocol caps its packet — and a truncated list looks
 * exactly like everyone else having left. Closing sessions is only safe when the source
 * reported as many names as it reported players, so a partial list only ever *adds*.
 */
function reconcileOnline(
  roster: Roster,
  online: readonly string[],
  now: number,
  complete: boolean,
): boolean {
  let changed = false;

  // A complete list may make room for new arrivals. Never infer that
  // an unlisted player left from a truncated or duplicate response.
  if (complete) {
    const present = new Set(online.map((name) => name.toLowerCase()));
    for (const [key, player] of roster) {
      if (player.onlineSince === null || present.has(key)) continue;
      if (closeSession(roster, player.name, now)) changed = true;
    }
  }
  for (const name of online.slice(0, MAX_TRACKED_PLAYERS)) {
    if (observePlayer(roster, { kind: 'join', name }, now, false)) changed = true;
    else {
      const player = roster.get(name.toLowerCase());
      if (player) player.lastSeen = Math.max(player.lastSeen, now);
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Server context
// ---------------------------------------------------------------------------

interface ServerContext extends GameContext {
  server: ServerRow;
}

interface GameContext {
  properties?: ReturnType<typeof readServerProperties>;
  server: Pick<ServerRow, 'id' | 'name' | 'containerId' | 'blueprintKey' | 'suspended' | 'status'>;
  node: NodeRow;
  blueprint: Blueprint | null;
  allocations: Array<{
    portName: string | null;
    hostIp: string;
    hostPort: number;
    protocol: string;
  }>;
  variables: Record<string, string>;
}

// Contexts live for one request only. Share a single read between the
// RCON password lookup, two parallel ban queries and the roster settings.
function propertiesFor(context: GameContext) {
  return (context.properties ??= readProjected(context.server.id, 'rcon'));
}

function parseVariables(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}

async function loadContext(serverId: string): Promise<ServerContext> {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { node: true, allocations: true },
  });
  if (!server) throw notFound('server');

  let blueprint: Blueprint | null = null;
  try {
    blueprint = getBlueprint(server.blueprintKey);
  } catch {
    // A server whose blueprint file was removed still has a history worth showing.
    blueprint = null;
  }

  return {
    server,
    node: server.node,
    blueprint,
    allocations: server.allocations,
    variables: parseVariables(server.variables),
  };
}

const TRUTHY = new Set(['true', '1', 'yes', 'on']);
const FALSY = new Set(['false', '0', 'no', 'off']);

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalised = value.trim().toLowerCase();
  if (TRUTHY.has(normalised)) return true;
  if (FALSY.has(normalised)) return false;
  return fallback;
}

/**
 * The address this process reaches a published container port on.
 *
 * An allocation binds `0.0.0.0`, which is not an address anything can dial, so the node's
 * `publicHost` stands in — it is the operator's declaration of how this node is reached,
 * and it is already the address handed to players. A node whose allocations bind a
 * specific interface uses that instead.
 */
function hostFor(node: NodeRow, hostIp: string): string {
  return hostIp === '0.0.0.0' || hostIp === '::' || hostIp.length === 0 ? node.publicHost : hostIp;
}

/**
 * Minecraft: Java Edition only.
 *
 * `kick`, `ban`, `op` and `whitelist` are Minecraft's vocabulary. Several other blueprints
 * speak RCON, but they speak it with their own commands, and sending Minecraft's at them
 * would produce confident nonsense. Log-derived history below is game-agnostic and does
 * apply to all of them.
 */
function supportsPlayerAdministration(blueprint: Blueprint | null): boolean {
  return blueprint?.key === 'minecraft-java' && blueprint.features.rcon;
}

type RconResolution =
  { ok: true; endpoint: RconEndpoint } | { ok: false; reason: RconFailure; message: string };

/**
 * Works out where RCON is and what its password is.
 *
 * The password may come from the operator's `RCON_PASSWORD` variable or, when they left it
 * blank, from the `rcon.password` line the image generated into `server.properties`. Both
 * are checked, because the second is the default configuration — without it, RCON would be
 * unavailable on every server nobody explicitly configured.
 */
function configuredRcon(context: GameContext): RconResolution {
  const { server, node, blueprint, variables } = context;
  const name = server.name;

  if (
    !supportsPlayerAdministration(blueprint) ||
    !minecraftSupportsRcon(variables['TYPE'] ?? 'VANILLA')
  ) {
    return {
      ok: false,
      reason: 'not_supported',
      message: `${name} does not speak Minecraft's remote console.`,
    };
  }
  if (server.suspended || server.status !== 'running') {
    return { ok: false, reason: 'offline', message: `${name} is not running.` };
  }
  if (!flag(variables['ENABLE_RCON'], true)) {
    return {
      ok: false,
      reason: 'not_enabled',
      message: `RCON is turned off on ${name}. Turn on "Enable RCON" in its settings and restart it.`,
    };
  }

  const allocation = context.allocations.find((row) => row.portName === 'rcon');
  if (!allocation) {
    return {
      ok: false,
      reason: 'not_enabled',
      message: `${name} has no RCON port. Reinstall it to pick one up.`,
    };
  }

  const host = hostFor(node, allocation.hostIp);
  const endpoint: RconEndpoint = {
    host,
    port: allocation.hostPort,
    password: variables['RCON_PASSWORD']?.trim() ?? '',
  };
  if (panelUsesBridge() && !remoteDaemon(node)) {
    // A host binding on 127.0.0.1 would reach the panel itself from its
    // Compose bridge. Never fall back to that address or the public host.
    const { id, containerId } = server;
    const driver = getDriverForNode(node);
    const open = driver.openRcon?.bind(driver);
    if (
      !open ||
      !containerId ||
      !/^[0-9a-f]{64}$/.test(containerId) ||
      server.blueprintKey !== 'minecraft-java' ||
      allocation.protocol !== 'tcp' ||
      (variables['RCON_PORT'] && variables['RCON_PORT'] !== '25575')
    ) {
      return {
        ok: false,
        reason: 'unreachable',
        message:
          'Platter cannot open a private RCON connection to this game container. Check the game and Docker connection.',
      };
    }
    endpoint.relay = { containerId, driver, open: (signal) => open(id, containerId, signal) };
  } else if (panelOnlyAddress(node, host)) {
    return {
      ok: false,
      reason: 'unreachable',
      message:
        'The RCON address points back to Platter. Check the private connection to the game host.',
    };
  }
  return { ok: true, endpoint };
}

// Include the generated credential only when this request will use it.
function settingsProjection(context: ServerContext) {
  const configured = configuredRcon(context);
  return configured.ok && !configured.endpoint.password ? 'all' : 'settings';
}

async function resolveRcon(context: GameContext): Promise<RconResolution> {
  const configured = configuredRcon(context);
  if (!configured.ok || configured.endpoint.password) return configured;
  const name = context.server.name;
  let password: string;
  try {
    password = (await propertiesFor(context))?.get('rcon.password')?.trim() ?? '';
  } catch {
    return {
      ok: false,
      reason: 'no_password',
      message:
        'Platter could not read server.properties. Retry after the server finishes saving, or check the file in Files.',
    };
  }
  if (password.length === 0) {
    return {
      ok: false,
      reason: 'no_password',
      message: `Platter does not know ${name}'s RCON password yet. It appears after the first successful start, or you can set one in the server's settings.`,
    };
  }

  return {
    ok: true,
    endpoint: { ...configured.endpoint, password },
  };
}

// ---------------------------------------------------------------------------
// Running commands
// ---------------------------------------------------------------------------

export interface PlayerCommandOptions {
  logger?: FastifyBaseLogger;
}

async function runRcon(
  context: ServerContext,
  command: string,
  options: PlayerCommandOptions = {},
): Promise<string> {
  const resolution = await resolveRcon(context);
  if (!resolution.ok) throw rconError(resolution.reason, resolution.message);

  return rconCommand(resolution.endpoint, command, {
    key: context.server.id,
    label: context.server.name,
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

/**
 * Runs one console command over RCON.
 *
 * Exported for the scheduler and the console, which both need "send this to the game" with
 * a real answer rather than the write-to-stdin path that returns nothing.
 */
export async function sendRconCommand(
  serverId: string,
  command: string,
  options: PlayerCommandOptions = {},
): Promise<string> {
  if (/[\r\n]/.test(command)) {
    throw new PlatterError('bad_request', 'A console command cannot span multiple lines.');
  }
  return runRcon(await loadContext(serverId), command, options);
}

/** Whether RCON is usable right now, and why not when it is not. */
export async function rconStatus(
  serverId: string,
): Promise<{ available: boolean; reason: RconFailure | null; message: string | null }> {
  const resolution = await resolveRcon(await loadContext(serverId));
  return resolution.ok
    ? { available: true, reason: null, message: null }
    : { available: false, reason: resolution.reason, message: resolution.message };
}

// ---------------------------------------------------------------------------
// The server's roster files
// ---------------------------------------------------------------------------

const rosterSlot = workerPool(3, 24, 'Too many player lists are pending. Try again shortly.');
const rosterEntry = z.object({
  name: z.string().min(1).max(128),
  level: z.number().int().safe().optional(),
  reason: z.string().min(1).max(4096).optional(),
  source: z.string().min(1).max(256).optional(),
});
type RosterRow = z.infer<typeof rosterEntry>;
const rosterFile = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), entries: z.array(rosterEntry).max(10000) }),
  z.object({ status: z.literal('missing') }),
  z.object({ status: z.literal('unavailable') }),
]);

// A player flag chooses which mutating action the UI offers. Never turn an
// unsafe, oversize or partially rewritten role file into a negative flag.
function rows(file: z.infer<typeof rosterFile>, name: string): RosterRow[] {
  if (file.status === 'unavailable')
    throw new PlatterError(
      'service_unavailable',
      'Could not read ' +
        name +
        '. Retry after the server finishes saving, or check the file in Files.',
      { retryable: true },
    );
  return file.status === 'ready' ? file.entries : [];
}

type Projection = 'settings' | 'rcon' | 'all';
const playerProperties = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), text: z.string().max(256 * 1024) }),
  z.object({ status: z.literal('missing') }),
  z.object({ status: z.literal('unavailable') }),
  z.object({ status: z.literal('legacy') }),
]);

async function readRoster<T>(
  serverId: string,
  scope: 'players' | 'whitelist' | 'bans' | 'properties',
  schema: z.ZodType<T>,
  projection?: Projection,
) {
  // Count queue time too, so RCON can fall back when the pool is busy.
  const timeoutMs = scope === 'properties' ? 5_000 : 10_000;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await rosterSlot(
      () =>
        runNative(
          'platter-storage',
          [JSON.stringify({ op: 'roster', root: serverDataDir(serverId), scope, projection })],
          schema,
          // Three 2 MiB lists + the JSON-escaped 256 KiB properties subset.
          { maxBuffer: 8 * 1024 * 1024, timeoutMs, signal },
        ),
      signal,
    );
  } catch (error) {
    if (signal.aborted)
      throw new PlatterError(
        'service_unavailable',
        'Timed out reading player files. Try again shortly.',
        { retryable: true },
      );
    throw error;
  }
}

function projected(serverId: string, part: z.infer<typeof playerProperties>) {
  switch (part.status) {
    case 'missing':
      return null;
    case 'unavailable':
      throw new PlatterError('service_unavailable', 'Could not read server.properties.');
    // Escaped keys or continuations need the complete legacy parser.
    case 'legacy':
      return readServerProperties(serverId);
    case 'ready':
      return PropertiesFile.parse(part.text);
  }
}

async function readProjected(serverId: string, projection: Projection) {
  const files = await readRoster(
    serverId,
    'properties',
    z.object({ properties: playerProperties }),
    projection,
  );
  return projected(serverId, files.properties);
}

interface RosterFlags {
  ops: Map<string, RosterRow>;
  whitelist: Set<string>;
  bans: Map<string, RosterRow>;
}

async function readRosterFlags(context: ServerContext) {
  // A file called whitelist.json in another game has no Java roster semantics.
  if (!supportsPlayerAdministration(context.blueprint)) {
    return {
      properties: { status: 'missing' as const },
      flags: {
        ops: new Map<string, RosterRow>(),
        whitelist: new Set<string>(),
        bans: new Map<string, RosterRow>(),
      },
    };
  }
  const files = await readRoster(
    context.server.id,
    'players',
    z.object({
      ops: rosterFile,
      whitelist: rosterFile,
      bans: rosterFile,
      properties: playerProperties,
    }),
    settingsProjection(context),
  );
  const ops = rows(files.ops, 'ops.json');
  const whitelist = rows(files.whitelist, 'whitelist.json');
  const bans = rows(files.bans, 'banned-players.json');
  return {
    properties: files.properties,
    flags: {
      ops: new Map(ops.map((entry) => [entry.name.toLowerCase(), entry])),
      whitelist: new Set(whitelist.map((entry) => entry.name.toLowerCase())),
      bans: new Map(bans.map((entry) => [entry.name.toLowerCase(), entry])),
    },
  };
}

// ---------------------------------------------------------------------------
// The merged view
// ---------------------------------------------------------------------------

export interface PlayerRecord {
  name: string;
  online: boolean;
  /** Includes the session in progress, so it advances while a player is on. */
  playtimeMs: number;
  sessions: number;
  firstSeen: string | null;
  lastSeen: string | null;
  onlineSince: string | null;
  op: boolean;
  operatorLevel: number | null;
  whitelisted: boolean;
  banned: boolean;
  banReason: string | null;
}

export interface PlayerRoster {
  /** Where the online set came from. `logs` means nothing live could be reached. */
  source: 'rcon' | 'query' | 'logs';
  onlineCount: number;
  maxPlayers: number | null;
  /** Query can show a live roster even when RCON actions cannot be sent. */
  actionsUnavailable?: RconFailure | null;
  /** A partial observation must not close sessions for missing players. */
  namesComplete?: boolean;
  /** Why the live sources were not used. Null when `source` is `rcon` or `query`. */
  unavailable: RconFailure | null;
  unavailableMessage: string | null;
  whitelistEnabled: boolean | null;
  players: PlayerRecord[];
}

function toRecord(player: StoredPlayer, flags: RosterFlags, now: number): PlayerRecord {
  const key = player.name.toLowerCase();
  const op = flags.ops.get(key);
  const ban = flags.bans.get(key);
  const live = player.onlineSince === null ? 0 : Math.max(0, now - player.onlineSince);

  return {
    name: player.name,
    online: player.onlineSince !== null,
    playtimeMs: player.playtimeMs + live,
    sessions: player.sessions,
    firstSeen: player.firstSeen > 0 ? new Date(player.firstSeen).toISOString() : null,
    lastSeen: player.lastSeen > 0 ? new Date(player.lastSeen).toISOString() : null,
    onlineSince: player.onlineSince === null ? null : new Date(player.onlineSince).toISOString(),
    op: op !== undefined,
    operatorLevel: op?.level ?? null,
    whitelisted: flags.whitelist.has(key),
    banned: ban !== undefined,
    banReason: ban?.reason ?? null,
  };
}

interface LiveOnline {
  source: 'rcon' | 'query' | 'logs';
  names: string[] | null;
  onlineCount: number | null;
  maxPlayers: number | null;
  /** Whether `names` holds everyone, or only as many as the server was willing to print. */
  complete: boolean;
  actionsUnavailable?: RconFailure | null;
  unavailable: RconFailure | null;
  unavailableMessage: string | null;
}

/**
 * Asks the server who is online, preferring RCON and falling back to the query protocol.
 *
 * Query is worth the second attempt: it is the source that survives `enable-rcon=false`,
 * which is a configuration plenty of operators choose deliberately. When neither answers,
 * the log-derived set stands on its own and the caller is told which it got.
 */
async function readOnline(
  context: GameContext,
  includeNames = true,
  sample?: { resolution?: RconResolution; signal: AbortSignal },
): Promise<LiveOnline> {
  const empty: LiveOnline = {
    source: 'logs',
    names: null,
    onlineCount: null,
    maxPlayers: null,
    complete: false,
    unavailable: null,
    unavailableMessage: null,
  };

  if (context.server.suspended || context.server.status !== 'running') {
    return { ...empty, unavailable: 'offline', unavailableMessage: 'This server is not running.' };
  }

  sample?.signal.throwIfAborted();
  const resolution = sample?.resolution ?? (await resolveRcon(context));
  sample?.signal.throwIfAborted();
  if (resolution.ok) {
    try {
      const parsed = parseListOutput(
        await rconCommand(resolution.endpoint, playerCommands.list(), {
          key: context.server.id,
          label: context.server.name,
        }),
      );
      if (parsed) {
        return {
          source: 'rcon',
          names: parsed.players,
          onlineCount: parsed.online,
          maxPlayers: parsed.max,
          complete: parsed.complete,
          unavailable: null,
          unavailableMessage: null,
        };
      }
    } catch (error) {
      const reason = rconFailureOf(error);
      if (reason === null) throw error;
      empty.unavailable = reason;
      empty.unavailableMessage = error instanceof PlatterError ? error.message : null;
    }
  } else {
    empty.unavailable = resolution.reason;
    empty.unavailableMessage = resolution.message;
  }

  sample?.signal.throwIfAborted();
  const queryPort = context.allocations.find((row) => row.portName === 'query');
  if (
    queryPort &&
    context.blueprint?.key === 'minecraft-java' &&
    minecraftSupportsQuery(context.variables['TYPE'] ?? 'VANILLA') &&
    flag(context.variables['ENABLE_QUERY'], true) &&
    !panelOnlyAddress(context.node, hostFor(context.node, queryPort.hostIp))
  ) {
    const options = {
      host: hostFor(context.node, queryPort.hostIp),
      port: queryPort.hostPort,
      timeoutMs: QUERY_TIMEOUT_MS,
      ...(sample && { signal: sample.signal }),
      denyLoopback: panelUsesBridge() || remoteDaemon(context.node),
    };
    if (!includeNames) {
      const counts = await tryQueryBasic(options);
      if (!counts.ok) return empty;
      return {
        ...empty,
        source: 'query',
        onlineCount: counts.stat.onlinePlayers,
        maxPlayers: counts.stat.maxPlayers,
        unavailable: null,
        unavailableMessage: null,
      };
    }
    const outcome = await tryQueryFull(options);
    if (outcome.ok) {
      // Duplicates, decorated names and packet limits can all make the
      // returned set partial. Only distinct game names can prove a full list.
      const names = new Map<string, string>();
      for (const name of outcome.stat.players) {
        if (isValidPlayerName(name) && !names.has(name.toLowerCase()))
          names.set(name.toLowerCase(), name);
      }
      return {
        source: 'query',
        names: [...names.values()],
        onlineCount: outcome.stat.onlinePlayers,
        maxPlayers: outcome.stat.maxPlayers,
        complete:
          outcome.stat.players.length === names.size && names.size === outcome.stat.onlinePlayers,
        actionsUnavailable: empty.unavailable,
        unavailable: null,
        unavailableMessage: null,
      };
    }
  }

  return empty;
}

/**
 * The whole roster: who is on now, and everyone the server has ever seen.
 *
 * History comes back even when the server is off — that is the point of persisting it —
 * so this endpoint never fails just because nothing is running.
 */
export async function getPlayerRoster(serverId: string): Promise<PlayerRoster> {
  const context = await loadContext(serverId);
  const tracker = trackers.get(serverId);
  const revision = tracker?.revision;
  const { roster, original } = tracker
    ? { roster: tracker.roster, original: null }
    : await loadRoster(context.server);
  const now = Date.now();

  const reading = readRosterFlags(context);
  context.properties = reading.then(({ properties }) => projected(serverId, properties));
  const [live, { flags }, properties] = await Promise.all([
    readOnline(context),
    reading,
    context.properties.catch(() => null),
  ]);

  let changed = false;
  // A response may have spent seconds in the RCON queue. A newer log
  // observation, shutdown or completed sample must take precedence.
  if (tracker && (trackers.get(serverId) !== tracker || tracker.revision !== revision)) {
    live.unavailable ??= live.actionsUnavailable ?? null;
    live.source = 'logs';
    live.names = null;
    live.onlineCount = null;
  } else if (live.names !== null) {
    if (tracker) tracker.revision++;
    changed = reconcileOnline(roster, live.names, now, live.complete);
  } else if (
    context.server.suspended ||
    (context.server.status !== 'running' && context.server.status !== 'starting')
  ) {
    changed = closeAllSessions(roster, now);
  }
  if (changed) await persist(context.server, roster, tracker, original);

  const players = [...roster.values()]
    .map((player) => toRecord(player, flags, now))
    .sort(
      (left, right) =>
        Number(right.online) - Number(left.online) ||
        (right.lastSeen ?? '').localeCompare(left.lastSeen ?? '') ||
        left.name.localeCompare(right.name),
    );

  const onlineFromRoster = players.filter((player) => player.online).length;

  return {
    source: live.source,
    ...(live.source === 'query' && { actionsUnavailable: live.actionsUnavailable ?? null }),
    ...(live.source !== 'logs' && {
      namesComplete: live.complete && onlineFromRoster === live.onlineCount,
    }),
    onlineCount: live.onlineCount ?? onlineFromRoster,
    maxPlayers: live.maxPlayers ?? properties?.getNumber('max-players') ?? null,
    unavailable: live.unavailable,
    unavailableMessage:
      context.server.blueprintKey === 'valheim' && live.unavailable === 'not_supported'
        ? 'Valheim records character sightings only. Online count, session length and departures are unknown.'
        : live.unavailableMessage,
    whitelistEnabled: properties?.getBoolean('white-list') ?? null,
    players,
  };
}

/**
 * Just the counts, for the dashboard grid and the stats frame.
 *
 * Returns null rather than zero when nothing could be reached: "nobody is playing" and
 * "we could not ask" look identical as a number and are very different to an operator.
 */
export async function getPlayerCount(
  serverId: string,
  signal?: AbortSignal,
): Promise<{ online: number; max: number | null } | null> {
  signal?.throwIfAborted();
  const context = await loadContext(serverId);
  const live = await readOnline(context, false, signal ? { signal } : undefined);
  if (live.onlineCount === null) return null;
  return { online: live.onlineCount, max: live.maxPlayers };
}

// A generated RCON password needs one of the three roster workers. Leave one
// available to interactive readers even if every game has an auto-generated password.
const backgroundResolution = workerPool(2, 2, 'Background game checks are busy.');

// Fetch once per tick. Launching Prisma findUnique as each slot became
// available would turn a single pass into up to three queries per server.
export async function listGameTargets() {
  const captured = performance.now();
  const rows = await prisma.server.findMany({
    where: { status: 'running', suspended: false, blueprintKey: 'minecraft-java' },
    select: {
      id: true,
      createdAt: true,
      nodeId: true,
      containerId: true,
      startedAt: true,
      name: true,
      blueprintKey: true,
      status: true,
      suspended: true,
      node: true,
      variables: true,
      allocations: {
        where: { portName: { in: ['rcon', 'query'] } },
        select: { portName: true, hostIp: true, hostPort: true, protocol: true },
      },
    },
  });
  return rows.map(({ variables: raw, node, allocations, ...server }) => {
    const all = parseVariables(raw);
    const variables: Record<string, string> = {};
    // Keep unrelated credentials out of the work queue.
    for (const key of ['TYPE', 'ENABLE_QUERY', 'ENABLE_RCON', 'RCON_PASSWORD', 'RCON_PORT']) {
      const value = all[key];
      if (value !== undefined) variables[key] = value;
    }
    return { ...server, node, allocations, variables, captured };
  });
}

/** Use one resolution for both readings. The chart needs TPS, never MSPT. */
export async function getGameMetrics(
  target: Awaited<ReturnType<typeof listGameTargets>>[number],
  signal: AbortSignal,
) {
  let context: GameContext;
  if (performance.now() - target.captured > 10_000) {
    // A saturated queue can lag behind configuration or allocation changes.
    const fresh = await loadContext(target.id);
    const row = fresh.server;
    if (
      row.createdAt.getTime() !== target.createdAt.getTime() ||
      row.nodeId !== target.nodeId ||
      row.containerId !== target.containerId ||
      row.startedAt?.getTime() !== target.startedAt?.getTime()
    )
      return null;
    context = fresh;
  } else {
    const { node, allocations, variables } = target;
    context = {
      server: target,
      node,
      allocations,
      variables,
      blueprint: getBlueprint(target.blueprintKey),
    };
  }
  const { server } = context;
  if (
    signal.aborted ||
    server.suspended ||
    server.status !== 'running' ||
    context.blueprint?.key !== 'minecraft-java'
  )
    return null;

  const resolution = await backgroundResolution(() => resolveRcon(context), signal);
  if (signal.aborted) return null;
  const [players, tps] = await Promise.all([
    readOnline(context, false, { resolution, signal })
      .then((live) => live.onlineCount)
      .catch(() => null),
    resolution.ok
      ? rconCommand(resolution.endpoint, 'tps', { key: server.id, label: server.name })
          .then((output) => parseTps(output)?.oneMinute ?? null)
          .catch(() => null)
      : null,
  ]);
  return signal.aborted ? null : { players, tps };
}

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

/** Raised when the game answered but refused. The text is the server's own words. */
function refused(command: string, output: string): PlatterError {
  return new PlatterError('bad_request', output.trim() || `${command} was refused.`);
}

async function runAdminCommand(
  serverId: string,
  command: string,
  options: PlayerCommandOptions = {},
): Promise<string> {
  const context = await loadContext(serverId);
  const output = await runRcon(context, command, options);
  if (looksLikeFailure(output)) throw refused(command, output);
  return output.trim();
}

export async function kickPlayer(
  serverId: string,
  name: string,
  reason: string | null = null,
  options: PlayerCommandOptions = {},
): Promise<string> {
  return runAdminCommand(
    serverId,
    playerCommands.kick(assertPlayerName(name), assertReason(reason)),
    options,
  );
}

export async function banPlayer(
  serverId: string,
  name: string,
  reason: string | null = null,
  options: PlayerCommandOptions = {},
): Promise<string> {
  return runAdminCommand(
    serverId,
    playerCommands.ban(assertPlayerName(name), assertReason(reason)),
    options,
  );
}

export async function pardonPlayer(
  serverId: string,
  name: string,
  options: PlayerCommandOptions = {},
): Promise<string> {
  return runAdminCommand(serverId, playerCommands.pardon(assertPlayerName(name)), options);
}

export async function banIp(
  serverId: string,
  ip: string,
  reason: string | null = null,
  options: PlayerCommandOptions = {},
): Promise<string> {
  return runAdminCommand(
    serverId,
    playerCommands.banIp(assertIpAddress(ip), assertReason(reason)),
    options,
  );
}

export async function pardonIp(
  serverId: string,
  ip: string,
  options: PlayerCommandOptions = {},
): Promise<string> {
  return runAdminCommand(serverId, playerCommands.pardonIp(assertIpAddress(ip)), options);
}

export async function setOperator(
  serverId: string,
  name: string,
  op: boolean,
  options: PlayerCommandOptions = {},
): Promise<string> {
  const player = assertPlayerName(name);
  return runAdminCommand(
    serverId,
    op ? playerCommands.op(player) : playerCommands.deop(player),
    options,
  );
}

export async function setWhitelisted(
  serverId: string,
  name: string,
  whitelisted: boolean,
  options: PlayerCommandOptions = {},
): Promise<string> {
  const player = assertPlayerName(name);
  return runAdminCommand(
    serverId,
    whitelisted ? playerCommands.whitelistAdd(player) : playerCommands.whitelistRemove(player),
    options,
  );
}

export async function setWhitelistEnabled(
  serverId: string,
  enabled: boolean,
  options: PlayerCommandOptions = {},
): Promise<string> {
  return runAdminCommand(
    serverId,
    enabled ? playerCommands.whitelistOn() : playerCommands.whitelistOff(),
    options,
  );
}

// Outside the RCON fallback catch: an unsupported game must never fall through
// to reading Minecraft files, even while offline.
async function loadAccessListContext(serverId: string) {
  const context = await loadContext(serverId);
  if (!supportsPlayerAdministration(context.blueprint)) {
    throw rconError(
      'not_supported',
      'Player access lists are available only for Minecraft Java servers.',
    );
  }
  return context;
}

export interface WhitelistView {
  enabled: boolean | null;
  names: string[];
  /** True when the names came from the running server rather than from `whitelist.json`. */
  live: boolean;
}

/**
 * The whitelist, from the server when it is up and from `whitelist.json` when it is not.
 *
 * The file is what the server loads at boot, so reading it offline is not a guess — it is
 * the same list the server will use on its next start.
 */
export async function getWhitelist(serverId: string): Promise<WhitelistView> {
  const context = await loadAccessListContext(serverId);
  context.properties = readProjected(serverId, settingsProjection(context));
  const properties = await context.properties.catch(() => null);
  const enabled = properties?.getBoolean('white-list') ?? null;

  try {
    const parsed = parseWhitelistOutput(await runRcon(context, playerCommands.whitelistList()));
    if (parsed) return { enabled, names: parsed, live: true };
  } catch (error) {
    if (rconFailureOf(error) === null) throw error;
  }

  const files = await readRoster(serverId, 'whitelist', z.object({ whitelist: rosterFile }));
  const file = rows(files.whitelist, 'whitelist.json');
  return { enabled, names: file.map((entry) => entry.name), live: false };
}

export interface BanView {
  players: BanEntry[];
  ips: BanEntry[];
  live: boolean;
}

export async function getBans(serverId: string): Promise<BanView> {
  const context = await loadAccessListContext(serverId);
  try {
    const [players, ips] = await Promise.all([
      runRcon(context, playerCommands.banlistPlayers()),
      runRcon(context, playerCommands.banlistIps()),
    ]);
    return { players: parseBanlistOutput(players), ips: parseBanlistOutput(ips), live: true };
  } catch (error) {
    if (rconFailureOf(error) === null) throw error;
  }

  const files = await readRoster(serverId, 'bans', z.object({ bans: rosterFile, ips: rosterFile }));
  const players = rows(files.bans, 'banned-players.json');
  const ips = rows(files.ips, 'banned-ips.json');
  const toEntry = (entry: RosterRow): BanEntry => ({
    target: entry.name,
    source: entry.source ?? null,
    reason: entry.reason ?? null,
  });
  return { players: players.map(toEntry), ips: ips.map(toEntry), live: false };
}

const HEALTH_REASONS: Record<RconFailure, HealthUnavailableReason> = {
  not_supported: 'unsupported',
  // Fixable from the settings page, which is the whole reason these are not `offline`.
  not_enabled: 'unconfigured',
  no_password: 'unconfigured',
  offline: 'offline',
  // The server is up and configured; the channel itself did not answer.
  timeout: 'unreadable',
  unreachable: 'unreadable',
  auth_failed: 'unreadable',
  protocol_error: 'unreadable',
};

/** Tick health, or an honest "this server does not report it". */
export async function getServerHealth(serverId: string): Promise<MinecraftHealth> {
  const context = await loadContext(serverId);
  const resolution = await resolveRcon(context);
  if (!resolution.ok) {
    // `resolveRcon` already distinguishes "this game has no RCON" from "RCON is off on this
    // server" from "the server is not up". Collapsing the middle case into `offline` is what
    // made a running server tell the operator to start it.
    return { tps: null, mspt: null, unavailable: HEALTH_REASONS[resolution.reason] };
  }
  return readMinecraftHealth((command) =>
    rconCommand(resolution.endpoint, command, {
      key: context.server.id,
      label: context.server.name,
    }),
  );
}

// ---------------------------------------------------------------------------
// Log-derived tracking
// ---------------------------------------------------------------------------

interface Tracker {
  revision: number;
  serverId: string;
  roster: Roster;
  signals: CompiledPlayerSignals;
  unsubscribe: () => void;
  flushTimer: NodeJS.Timeout | null;
  dirty: boolean;
  writing?: Promise<void>;
}

const trackers = new Map<string, Tracker>();
let syncTimer: NodeJS.Timeout | null = null;
// A pass owns its snapshot only while current. Deletion can invalidate one row
// after the query has started, and shutdown invalidates the entire pass.
let syncing: Set<string> | undefined;
const retiring = new Map<string, Promise<void>>();
let trackerLogger: FastifyBaseLogger | undefined;

async function persist(
  server: ServerRow,
  roster: Roster,
  tracker: Tracker | undefined,
  original: string | null,
): Promise<void> {
  if (tracker) {
    markDirty(tracker);
    return;
  }
  // The first roster read can race startup or deletion before a tracker
  // exists. Settings have no server foreign key. Check the same live boot
  // in the write transaction so a late reply cannot recreate deleted history.
  const { id, startedAt, containerId } = server;
  await writeTransaction(async (tx) => {
    const current = await tx.server.findFirst({
      where: { id, status: 'running', suspended: false, startedAt, containerId },
      select: { id: true },
    });
    if (!current) throw notFound('running server');
    // A second poll might already have persisted a more recent sample.
    const stored = await tx.setting.findUnique({ where: { key: settingKey(id) } });
    if (!trackers.has(id) && (stored?.value ?? null) === original) await saveRoster(id, roster, tx);
  });
}

function markDirty(tracker: Tracker): void {
  if (trackers.get(tracker.serverId) !== tracker) return;
  tracker.dirty = true;
  if (tracker.flushTimer) return;
  tracker.flushTimer = setTimeout(() => {
    tracker.flushTimer = null;
    void flush(tracker);
  }, FLUSH_DEBOUNCE_MS);
  // Unref'd: pending player history must never be the reason the process will not exit.
  tracker.flushTimer.unref();
}

async function flush(tracker: Tracker): Promise<void> {
  // Serialize the final write behind any debounce already in progress.
  while (tracker.writing) await tracker.writing.catch(() => undefined);
  if (!tracker.dirty) return;
  tracker.dirty = false;
  try {
    tracker.writing = saveRoster(tracker.serverId, tracker.roster);
    await tracker.writing;
  } catch (error) {
    tracker.dirty = true;
    trackerLogger?.warn(
      { err: error, serverId: tracker.serverId },
      'could not save player history',
    );
  } finally {
    delete tracker.writing;
  }
}

/**
 * Starts watching one server's console for joins and leaves.
 *
 * The subscription is what keeps the log stream open. `LogHub` reference-counts its driver
 * stream and tears it down when the last watcher leaves, so without a listener here the
 * console output only exists while somebody has the console page open — and player history
 * would have holes shaped like "nobody was looking".
 */
async function startTracker(
  server: ServerRow & { node: NodeRow },
  blueprint: Blueprint,
  pass: Set<string>,
): Promise<void> {
  if (trackers.has(server.id) || pass.has(server.id)) return;

  if (retiring.has(server.id)) await retiring.get(server.id);
  const { roster } = await loadRoster(server);
  if (syncing !== pass || pass.has(server.id)) return;
  const signals = compilePlayerSignals(blueprint.signals, blueprint.key);
  const hub = getLogHub(server.id);

  const tracker: Tracker = {
    revision: 0,
    serverId: server.id,
    roster,
    signals,
    unsubscribe: () => undefined,
    flushTimer: null,
    dirty: false,
  };

  let active = true;
  let started = server.startedAt?.getTime() ?? 0;
  tracker.unsubscribe = hub.subscribe((event) => {
    if (event.type === 'status') {
      tracker.revision++;
      if (event.status === 'starting' && !active) started = Date.now();
      active = event.status === 'running' || event.status === 'starting';
      if (!active && closeAllSessions(roster, Date.now())) markDirty(tracker);
      return;
    }
    if (event.type !== 'line' || event.wrapped || !active || event.line.stream === 'system') return;

    const match = matchPlayerEvent(event.line.content, signals);
    if (!match) return;
    const at = Math.min(Date.now(), Date.parse(event.line.timestamp));
    if (at < started) return;
    tracker.revision++;
    const changed = observePlayer(roster, match, at, blueprint.key === 'valheim');
    if (changed) markDirty(tracker);
  });

  trackers.set(server.id, tracker);

  // `attach` is idempotent, so this joins the stream lifecycle already opened for the boot
  // watcher rather than opening a second one.
  hub.attach({ driver: getDriverForNode(server.node), signals: blueprint.signals, tail: 0 });
}

function stopTracker(serverId: string, closeSessions: boolean): Promise<void> {
  const tracker = trackers.get(serverId);
  if (!tracker) return retiring.get(serverId) ?? Promise.resolve();
  trackers.delete(serverId);

  tracker.unsubscribe();
  if (tracker.flushTimer) {
    clearTimeout(tracker.flushTimer);
    tracker.flushTimer = null;
  }
  if (closeSessions && closeAllSessions(tracker.roster, Date.now())) tracker.dirty = true;
  closeRcon(serverId);
  const done = flush(tracker).finally(() => {
    retiring.delete(serverId);
  });
  retiring.set(serverId, done);
  return done;
}

/**
 * Brings the tracker set in line with which servers are actually running.
 *
 * Driven by a poll rather than by lifecycle callbacks so it is self-healing: a server that
 * came up during a Platter restart, or one whose status changed without this module being
 * told, is picked up on the next pass instead of being invisible until it restarts.
 */
export async function syncPlayerTrackers(): Promise<void> {
  if (syncing) return;
  const pass = new Set<string>();
  syncing = pass;
  try {
    const rows = await prisma.server.findMany({
      where: { status: { in: ['running', 'starting'] }, suspended: false },
      include: { node: true },
    });

    const wanted = new Set<string>();
    for (const row of rows) {
      if (syncing !== pass) return;
      let blueprint: Blueprint;
      try {
        blueprint = getBlueprint(row.blueprintKey);
      } catch {
        continue;
      }
      // A blueprint with no join patterns has nothing to derive, and holding its log
      // stream open would be pure cost on the daemon.
      if (blueprint.signals.playerJoin.length === 0) continue;

      wanted.add(row.id);
      try {
        await startTracker(row, blueprint, pass);
      } catch (error) {
        trackerLogger?.warn(
          { err: error, serverId: row.id },
          'could not start player tracking for this server',
        );
      }
    }

    for (const serverId of [...trackers.keys()]) {
      if (syncing !== pass) return;
      if (wanted.has(serverId)) continue;
      await stopTracker(serverId, true);
    }
  } finally {
    if (syncing === pass) syncing = undefined;
  }
}

export interface PlayerTrackingOptions {
  intervalMs?: number;
  logger?: FastifyBaseLogger;
}

export function startPlayerTracking(options: PlayerTrackingOptions = {}): void {
  void stopPlayerTracking();
  trackerLogger = options.logger;

  const interval = Math.max(MIN_SYNC_INTERVAL_MS, options.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS);
  syncTimer = setInterval(() => {
    void syncPlayerTrackers().catch((error: unknown) => {
      trackerLogger?.warn({ err: error }, 'player tracking sync failed');
    });
  }, interval);
  syncTimer.unref();

  void syncPlayerTrackers().catch((error: unknown) => {
    trackerLogger?.warn({ err: error }, 'player tracking sync failed');
  });
}

/**
 * Stops every tracker without closing sessions.
 *
 * Shutdown is not a departure: the players are still on the server, which keeps running as
 * a container. Their `onlineSince` stays set and the next start picks the session back up
 * where it left off.
 */
export async function stopPlayerTracking(): Promise<void> {
  syncing = undefined;
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
  for (const serverId of [...trackers.keys()]) {
    void stopTracker(serverId, false);
  }
  if (!retiring.size) return;
  try {
    await withTimeout(Promise.all(retiring.values()), 2000, 'Timed out draining player history.');
  } catch {
    trackerLogger?.warn('Player history did not finish saving before shutdown.');
  }
}

/** Called when a server is deleted: its history has nothing left to describe. */
export async function forgetPlayerHistory(serverId: string): Promise<void> {
  syncing?.add(serverId);
  await stopTracker(serverId, false);
  await prisma.setting.deleteMany({ where: { key: settingKey(serverId) } });
}

/** Test hook. Drops every tracker and pooled socket without touching stored history. */
export function resetPlayerState(): void {
  void stopPlayerTracking();
  closeAllRcon();
  trackerLogger = undefined;
}
