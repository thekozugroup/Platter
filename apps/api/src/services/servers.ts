import { createHmac } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import type { Allocation, Node as NodeRow, Prisma } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import {
  PlatterError,
  POWER_PERMISSIONS,
  SERVER_PERMISSIONS,
  USER_ROLES,
  SERVER_STATUSES,
  formatAddress,
  formatMegabytes,
  bedrockTransport,
  minecraftHeapProblem,
  modpackJavaVersions,
  modpackProjectIdSchema,
  modpackVersionIdSchema,
  roleAtLeast,
  type Blueprint,
  type BlueprintVariable,
  type CreateServerRequest,
  type ListServersQuery,
  type Paginated,
  type ResourceLimits,
  type Server,
  type ServerAllocation,
  type ServerPermission,
  type ServerStats,
  type ServerStatus,
  type ServerSubuser,
  type UpdateSubuserRequest,
  type ServerSummary,
  type UpdateServerRequest,
  type UserRole,
} from '@platter/shared';
import { stagedPack } from './modpack-boot.js';
import { config } from '../config.js';
import { prisma, writeTransaction } from '../db.js';
import { checkBedrockSettings } from '../blueprints/minecraft-bedrock.js';
import { valheimSchedule } from '../blueprints/valheim.js';
import { serverDataDir } from '../lib/paths.js';
import {
  alreadyExists,
  badRequest,
  conflict,
  forbidden,
  isPrismaKnownError,
  notFound,
  validationFailed,
} from '../lib/errors.js';
import { constantTimeEqual } from '../lib/password.js';
import { newId } from '../lib/ids.js';
import { parseServerVariables } from '../lib/server-variables.js';
import { withDataEdit } from '../lib/restore-guard.js';
import { getDriver, getDriverForNode } from '../orchestration/registry.js';
import {
  allocatePorts,
  toServerAllocation,
  claimAllocations,
  releasePorts,
  releaseReservations,
} from './allocations.js';
import { assertConsoleInput, getBlueprint } from './blueprints.js';
import { workerPool } from '../lib/worker-pool.js';
import { sharedSnapshot, measured } from './live-read.js';
import { liveDiskUsage } from './disk-usage.js';
import {
  installServer,
  withIdleServerLock,
  withServerLock,
  withStoppedServer,
} from './lifecycle.js';
import { bedrockConnection, resolveConnectStrings } from './network.js';
import { detectModpack, type ModpackRef } from './modpacks.js';
import { listWatchBadges, retireWatch } from './modpack-watch.js';
import type { ContainerUsage } from '../orchestration/driver.js';
import { getPlayerCount } from './players.js';
import {
  activeFamily,
  liveActor,
  assertScope,
  type AuthContext,
  type AuthenticatedUser,
  type BrowserAuth,
  type ServerRecord,
} from '../plugins/auth.js';

/**
 * Everything between the `Server` row and the shapes `@platter/shared` puts on the wire.
 *
 * Three columns are JSON-in-TEXT because SQLite has no JSON type (`variables`, subuser
 * `permissions`) and one closed set is stored as a string (`status`). All of them are
 * parsed defensively on the way out: a row a human edited with `sqlite3`, or one written
 * by a newer build, degrades to something renderable instead of failing the whole page.
 */

/** Variable values become container environment variables, so they are bounded here. */
const MAX_VARIABLE_VALUE_LENGTH = 2048;

const ALL_SERVER_PERMISSIONS: ReadonlySet<ServerPermission> = new Set(SERVER_PERMISSIONS);

function isServerPermission(value: unknown): value is ServerPermission {
  return typeof value === 'string' && (SERVER_PERMISSIONS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Row -> wire
// ---------------------------------------------------------------------------

function isServerStatus(value: string): value is ServerStatus {
  return (SERVER_STATUSES as readonly string[]).includes(value);
}

/**
 * The status a client should see.
 *
 * `suspended` is a column, not a status, so that suspending a running server does not
 * lose the fact that it was running. It wins over the stored status on the wire because
 * every permission and power-action table keys off the status alone.
 */
export function presentStatus(row: { status: string; suspended: boolean }): ServerStatus {
  if (row.suspended) return 'suspended';
  // An unrecognised status means the row outran this build. `offline` is the honest
  // fallback: it renders, and the only action it permits is a start, which reconciles.
  return isServerStatus(row.status) ? row.status : 'offline';
}

/**
 * The modpack this server is configured to run, or null.
 *
 * Here rather than in `modpacks.ts` so the variables column is parsed by the one function
 * that knows how it is stored.
 */
export function modpackFor(
  server: Pick<ServerRecord, 'id' | 'variables'>,
  log?: FastifyBaseLogger,
): ModpackRef | null {
  return detectModpack(parseServerVariables(server.variables, server.id, log));
}

/**
 * Unknown permission strings are dropped rather than kept. A grant this build cannot
 * interpret must never be treated as "allow" — that is how a downgrade becomes a
 * privilege escalation.
 */
export function parseServerPermissions(
  raw: string,
  serverId: string,
  log?: FastifyBaseLogger,
): ServerPermission[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.error({ serverId }, 'subuser permissions column is not valid JSON');
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const permissions = new Set<ServerPermission>();
  for (const value of parsed) {
    if (isServerPermission(value)) permissions.add(value);
  }
  return [...permissions];
}

/**
 * What this principal may do on this server, or null when they have no relationship to
 * it at all — the caller turns null into a 404, never a 403, so probing an id it cannot
 * see tells an attacker nothing.
 */
export async function serverPermissionsFor(
  server: { id: string; ownerId: string },
  user: { id: string; role: UserRole },
  log?: FastifyBaseLogger,
  db: Prisma.TransactionClient = prisma,
): Promise<ReadonlySet<ServerPermission> | null> {
  if (roleAtLeast(user.role, 'admin') || server.ownerId === user.id) return ALL_SERVER_PERMISSIONS;

  const subuser = await db.serverSubuser.findUnique({
    where: { serverId_userId: { serverId: server.id, userId: user.id } },
    select: { permissions: true },
  });
  if (!subuser) return null;
  return new Set(parseServerPermissions(subuser.permissions, server.id, log));
}

export const PACK_WRITE_PERMISSIONS = [
  'server.view',
  'server.update',
  'files.write',
] as const satisfies readonly ServerPermission[];

export type PackActor = Pick<BrowserAuth, 'familyId' | 'validUntil'> & { user: { id: string } };

// Browser-only operations can outlive a login, a grant or an administrator role while
// fetching a release. Read the principal and grants in the caller's transaction.
export async function assertPackAccess(
  server: Pick<ServerRecord, 'id' | 'ownerId'>,
  actor: PackActor,
  required: readonly ServerPermission[],
  log: FastifyBaseLogger,
  db: Prisma.TransactionClient = prisma,
): Promise<ReadonlySet<ServerPermission>> {
  const user = await db.user.findUnique({
    where: { id: actor.user.id, ...activeFamily(actor.familyId) },
    select: { role: true, suspended: true },
  });
  const role = USER_ROLES.find((value) => value === user?.role);
  const denied = () => forbidden('You do not have permission to do that on this server.');
  if (!user || user.suspended || !role || actor.validUntil <= Date.now()) throw denied();
  const held = await serverPermissionsFor(server, { id: actor.user.id, role }, log, db);
  if (!held || required.some((permission) => !held.has(permission))) throw denied();
  return held;
}

/**
 * What a `password`-typed variable reads as once it has left the process. Never accepted
 * back as a value — see `updateServer`, which is what makes echoing it safe.
 */
export const REDACTED_VALUE = '[redacted]';

// These lists can contain usernames, Xbox XUIDs or Steam IDs. Keep the
// names explicit so an absent template cannot expose a saved list and
// public toggles like ENABLE_WHITELIST stay visible.
const PLAYER_LIST_KEYS = new Set([
  'OPS',
  'WHITELIST',
  'ALLOW_LIST_USERS',
  'ADMINLIST_IDS',
  'PERMITTEDLIST_IDS',
  'BANNEDLIST_IDS',
]);

/**
 * Protects credentials and player identities before server settings leave the process.
 *
 * Every reader goes through this, not just the agent surface: a `server.view` collaborator
 * reading `GET /servers/:id` was being handed the RCON password *and* the RCON port in one
 * response, which is a direct route to `op <self>` past every permission they were given.
 * The keys are reported so a client can still say "this is set"; the values are not.
 */
export function redactVariables(
  variables: Record<string, string>,
  blueprint: Blueprint | null,
  permissions: readonly ServerPermission[] = [],
): { variables: Record<string, string>; redacted: string[] } {
  const secrets = isSecretKeyFor(blueprint);

  const showLists = permissions.includes('players.read') || permissions.includes('server.update');
  const safe: Record<string, string> = {};
  const redacted: string[] = [];
  for (const [key, value] of Object.entries(variables)) {
    if (value.length > 0 && (secrets(key) || (!showLists && PLAYER_LIST_KEYS.has(key)))) {
      safe[key] = REDACTED_VALUE;
      redacted.push(key);
    } else {
      safe[key] = value;
    }
  }
  return { variables: safe, redacted };
}

/**
 * Names that read as a secret regardless of what any blueprint says.
 *
 * Only consulted when the blueprint is *unknown* — a file an operator removed or an upgrade
 * dropped. `isSecretKeyFor(null)` used to be the empty set, so a missing blueprint turned
 * `GET /servers/:id` into a cleartext dump of the RCON and admin passwords for every
 * `server.view` reader. Redaction has to fail towards hiding.
 */
const SECRET_KEY_PATTERN = /(PASSWORD|PASSWD|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY)/i;

function isSecretKeyFor(blueprint: Blueprint | null): (key: string) => boolean {
  if (blueprint === null) return (key) => SECRET_KEY_PATTERN.test(key);
  const declared = new Set(
    blueprint.variables
      .filter((variable) => variable.type === 'password')
      .map((variable) => variable.key),
  );
  return (key) => declared.has(key);
}

function toLimits(row: ServerRecord): ResourceLimits {
  return {
    memoryMb: row.memoryMb,
    diskMb: row.diskMb,
    cpuCores: row.cpuCores,
    swapMb: row.swapMb,
    ioWeight: row.ioWeight,
  };
}

/**
 * Allocations store the host side only; the container port belongs to the blueprint's
 * port definition, matched by name. A blueprint that has been removed from disk leaves us
 * without one, and the host port is the least wrong answer — it keeps the row renderable
 * so the operator can see what to clean up.
 */
function toAllocations(
  rows: readonly Allocation[],
  blueprint: Blueprint | null,
): ServerAllocation[] {
  return rows
    .map((row) => toServerAllocation(row, blueprint, rows))
    .sort(
      (left, right) =>
        Number(right.primary) - Number(left.primary) || left.hostPort - right.hostPort,
    );
}

export interface ServerWithAllocations extends ServerRecord {
  allocations: Allocation[];
}

// Bind edits to saved settings, including masked passwords and pack pins.
// A plain hash would allow guesses of hidden values. Domain-separate this
// opaque precondition from session tokens. It conveys no authority.
export function settingsRevision(row: ServerRecord): string {
  return createHmac('sha256', config.jwtSecret)
    .update('platter:server-settings:v1\0')
    .update(
      JSON.stringify([
        row.id,
        row.nodeId,
        row.ownerId,
        row.blueprintKey,
        row.name,
        row.description,
        row.autoStart,
        row.autoRestart,
        toLimits(row),
        row.variables,
      ]),
    )
    .digest('base64url');
}

export function toServerDto(
  row: ServerWithAllocations,
  blueprint: Blueprint | null,
  connection: Pick<Server, 'connectString' | 'bedrockIssue'>,
  permissions: Iterable<ServerPermission>,
  log?: FastifyBaseLogger,
): Server {
  const granted = [...permissions];
  const { variables, redacted } = redactVariables(
    parseServerVariables(row.variables, row.id, log),
    blueprint,
    granted,
  );
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    blueprintKey: row.blueprintKey,
    nodeId: row.nodeId,
    ownerId: row.ownerId,
    status: presentStatus(row),
    containerId: row.containerId,
    limits: toLimits(row),
    allocations: toAllocations(row.allocations, blueprint),
    ...connection,
    permissions: granted,
    ...(granted.includes('server.update') && { settingsRevision: settingsRevision(row) }),
    variables,
    redactedVariables: redacted,
    autoStart: row.autoStart,
    autoRestart: row.autoRestart,
    lastExitCode: row.lastExitCode,
    lastCrashAt: row.lastCrashAt?.toISOString() ?? null,
    installedAt: row.installedAt?.toISOString() ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

interface SummaryRow extends ServerRecord {
  node: { publicHost: string };
  allocations: Allocation[];
}

function toServerSummary(
  row: SummaryRow,
  connectString: string | undefined,
  source: ServerSummary['modpackSource'],
  issue: ServerSummary['bedrockIssue'],
): ServerSummary {
  const primary = row.allocations.find((allocation) => allocation.primary) ?? row.allocations[0];
  return {
    id: row.id,
    name: row.name,
    blueprintKey: row.blueprintKey,
    status: presentStatus(row),
    nodeId: row.nodeId,
    modpackSource: source ?? null,
    // The resolved connect string, never `hostIp` — that column is the bind address
    // (`0.0.0.0`), which is not something any player can dial. `publicHost:port` is the
    // fallback when no hostname resolves, which is what `connectString` already returns.
    ...(issue && { bedrockIssue: issue }),
    primaryAddress: issue
      ? null
      : (connectString ?? (primary ? formatAddress(row.node.publicHost, primary.hostPort) : null)),
    memoryMb: row.memoryMb,
    cpuCores: row.cpuCores,
    // Player counts need a live query against the game; the grid must stay cheap enough
    // to poll, so they are filled in by the console socket's stats frames instead.
    playersOnline: null,
    playersMax: null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The one-server form of `resolveConnectStrings`.
 *
 * The node is fetched here rather than joined into every caller's query because only the
 * `publicHost` column is wanted, and only as the numeric fallback for a hostname that does
 * not resolve.
 */
async function connectStringFor(
  row: ServerWithAllocations,
): Promise<Pick<Server, 'connectString' | 'bedrockIssue'>> {
  const { ip, issue } = bedrockConnection(row, row.allocations);
  if (issue) return { connectString: null, bedrockIssue: issue };
  const node = await prisma.node.findUnique({
    where: { id: row.nodeId },
    select: { publicHost: true },
  });
  if (!node) return { connectString: null };
  const resolved = await resolveConnectStrings([
    {
      id: row.id,
      blueprintKey: row.blueprintKey,
      publicHost: node.publicHost,
      bedrockIp: ip,
      allocations: row.allocations,
    },
  ]);
  return { connectString: resolved.get(row.id) ?? null };
}

/**
 * `getBlueprint` throws for an unknown key, which is right for creation and wrong for
 * rendering: a server whose blueprint file was deleted must still be listable and
 * deletable.
 */
async function findBlueprint(key: string, log?: FastifyBaseLogger): Promise<Blueprint | null> {
  try {
    return await getBlueprint(key);
  } catch (error) {
    if (error instanceof PlatterError && error.code === 'not_found') {
      log?.warn({ blueprintKey: key }, 'server references a blueprint that is no longer installed');
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function loadServerDto(
  serverId: string,
  permissions: Iterable<ServerPermission>,
  log?: FastifyBaseLogger,
): Promise<Server> {
  const row = await prisma.server.findUnique({
    where: { id: serverId },
    include: { allocations: true },
  });
  if (!row) throw notFound('server');
  const blueprint = await findBlueprint(row.blueprintKey, log);
  return toServerDto(row, blueprint, await connectStringFor(row), permissions, log);
}

/**
 * Members see the servers they own plus the ones they have been invited to; admins and
 * owners see everything. The scope is a `where` clause rather than a post-filter so the
 * page count is correct — filtering after pagination silently returns short pages.
 */
export async function listServers(
  query: ListServersQuery,
  user: Pick<AuthenticatedUser, 'id' | 'role'>,
  {
    includePowerPermissions = false,
    viewer,
  }: {
    includePowerPermissions?: boolean;
    viewer?: { auth: BrowserAuth; log: FastifyBaseLogger };
  } = {},
): Promise<Paginated<ServerSummary>> {
  const admin = roleAtLeast(user.role, 'admin');
  const scope: Prisma.ServerWhereInput = admin
    ? {}
    : { OR: [{ ownerId: user.id }, { subusers: { some: { userId: user.id } } }] };

  const filters: Prisma.ServerWhereInput[] = [scope];
  if (query.status) filters.push({ status: query.status });
  if (query.blueprintKey) filters.push({ blueprintKey: query.blueprintKey });
  if (query.nodeId) filters.push({ nodeId: query.nodeId });
  if (query.search) {
    const search = query.search.trim();
    if (search.length > 0) {
      // SQLite's LIKE is already case-insensitive for ASCII, and Prisma's `mode` option
      // is not supported on this provider — so no `mode: 'insensitive'` here.
      filters.push({
        OR: [
          { name: { contains: search } },
          { blueprintKey: { contains: search } },
          { id: search },
        ],
      });
    }
  }

  const where: Prisma.ServerWhereInput = { AND: filters };
  const orderBy: Prisma.ServerOrderByWithRelationInput =
    query.sort === 'name'
      ? { name: query.order }
      : query.sort === 'status'
        ? { status: query.order }
        : { createdAt: query.order };

  const [total, rows] = await Promise.all([
    prisma.server.count({ where }),
    prisma.server.findMany({
      where,
      orderBy,
      skip: (query.page - 1) * query.perPage,
      take: query.perPage,
      include: {
        // Load only this viewer's membership in one batch for the page.
        ...(includePowerPermissions &&
          !admin && {
            subusers: { where: { userId: user.id }, select: { permissions: true } },
          }),
        node: { select: { publicHost: true } },
        allocations: { orderBy: [{ primary: 'desc' }, { hostPort: 'asc' }] },
      },
    }),
  ]);

  // One pass for the whole page: the zone and the hostname assignment are per-install, not
  // per-server, so resolving them inside the map would repeat both for every card.
  const connections = rows.map((row) => bedrockConnection(row, row.allocations));
  const packs = rows.map((row) => (row.blueprintKey === 'minecraft-java' ? modpackFor(row) : null));
  const [badges, connectStrings] = await Promise.all([
    viewer
      ? listWatchBadges(
          rows.filter((_, i) => packs[i]?.source === 'modrinth'),
          viewer.auth,
          viewer.log,
        )
      : undefined,
    resolveConnectStrings(
      rows.map((row, index) => ({
        id: row.id,
        blueprintKey: row.blueprintKey,
        publicHost: row.node.publicHost,
        bedrockIp: connections[index]?.ip ?? null,
        allocations: row.allocations,
      })),
    ),
  ]);

  // Local to this page. Never expose a project identifier, persist a
  // fingerprint or call the registry while polling the server list.
  const groups = new Map<string, { index: number; first: ServerSummary }>();
  return {
    data: rows.map((row, index) => {
      const pack = packs[index];
      const summary = toServerSummary(
        row,
        connectStrings.get(row.id),
        pack?.source,
        connections[index]?.issue,
      );
      const badge = badges?.get(row.id);
      if (badge) summary.modpackWatch = badge;
      if (!includePowerPermissions) return summary;
      const held =
        admin || row.ownerId === user.id
          ? SERVER_PERMISSIONS
          : parseServerPermissions(row.subusers?.[0]?.permissions ?? '[]', row.id);
      if (pack?.source === 'modrinth' && held.includes('server.view')) {
        const group = groups.get(pack.ref);
        if (group) {
          group.first.modpackGroup = group.index;
          summary.modpackGroup = group.index;
        } else groups.set(pack.ref, { index, first: summary });
      }
      // All power routes also require server.view.
      summary.powerPermissions = held.includes('server.view')
        ? POWER_PERMISSIONS.filter((permission) => held.includes(permission))
        : [];
      return summary;
    }),
    meta: {
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.perPage)),
    },
  };
}

// ---------------------------------------------------------------------------
// Variable validation
// ---------------------------------------------------------------------------

class FieldErrors {
  readonly #details: Record<string, string[]> = {};

  add(path: string, message: string): void {
    const existing = this.#details[path];
    if (existing) existing.push(message);
    else this.#details[path] = [message];
  }

  get empty(): boolean {
    return Object.keys(this.#details).length === 0;
  }

  throwIfAny(): void {
    if (!this.empty) throw validationFailed(this.#details);
  }
}

const TRUTHY = ['true', '1', 'yes', 'on'];
const FALSY = ['false', '0', 'no', 'off'];

function compilePattern(
  variable: BlueprintVariable,
  blueprintKey: string,
  log?: FastifyBaseLogger,
): RegExp | null {
  if (variable.pattern === null) return null;
  try {
    // Blueprint files are operator-supplied, so their patterns are trusted exactly as
    // much as the image reference in the same file. Inputs are length-capped above.
    return new RegExp(variable.pattern);
  } catch {
    log?.error(
      { blueprintKey, variable: variable.key },
      'blueprint variable pattern is not a valid regular expression; skipping the check',
    );
    return null;
  }
}

function validateOne(
  variable: BlueprintVariable,
  raw: string,
  blueprintKey: string,
  errors: FieldErrors,
  log?: FastifyBaseLogger,
): string | null {
  const path = `variables.${variable.key}`;

  if (raw.length > MAX_VARIABLE_VALUE_LENGTH) {
    errors.add(path, `Keep this under ${MAX_VARIABLE_VALUE_LENGTH} characters.`);
    return null;
  }

  switch (variable.type) {
    case 'number': {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) {
        errors.add(path, `${variable.label} must be a number.`);
        return null;
      }
      if (variable.min !== null && parsed < variable.min) {
        errors.add(path, `${variable.label} cannot be below ${variable.min}.`);
        return null;
      }
      if (variable.max !== null && parsed > variable.max) {
        errors.add(path, `${variable.label} cannot be above ${variable.max}.`);
        return null;
      }
      // Normalised so `007` and `7` produce the same container environment.
      return String(parsed);
    }
    case 'boolean': {
      const normalised = raw.trim().toLowerCase();
      if (TRUTHY.includes(normalised)) return 'true';
      if (FALSY.includes(normalised)) return 'false';
      errors.add(path, `${variable.label} must be true or false.`);
      return null;
    }
    case 'enum': {
      if (variable.options.some((option) => option.value === raw)) return raw;
      errors.add(path, `Choose one of the offered options for ${variable.label}.`);
      return null;
    }
    case 'string':
    case 'password': {
      // For text, `min`/`max` bound the length — there is nothing else to compare.
      if (variable.min !== null && raw.length < variable.min) {
        errors.add(path, `${variable.label} needs at least ${variable.min} characters.`);
        return null;
      }
      if (variable.max !== null && raw.length > variable.max) {
        errors.add(path, `${variable.label} cannot be longer than ${variable.max} characters.`);
        return null;
      }
      const pattern = compilePattern(variable, blueprintKey, log);
      if (pattern && !pattern.test(raw)) {
        errors.add(path, `${variable.label} is not in the expected format.`);
        return null;
      }
      return raw;
    }
  }
}

/**
 * Resolves the values that will be written to the row.
 *
 * Only keys the blueprint declares survive: an unknown key in the request is dropped
 * rather than rejected, because it is either a stale form or an attempt to inject an
 * environment variable the blueprint never intended to expose.
 */
export function resolveVariables(
  blueprint: Blueprint,
  provided: Record<string, string>,
  log?: FastifyBaseLogger,
  memoryMb?: number,
  previousHeap?: { value: string | undefined; memoryMb: number },
  previousVariables?: Readonly<Record<string, string>>,
): Record<string, string> {
  const errors = new FieldErrors();
  const values: Record<string, string> = {};

  for (const variable of blueprint.variables) {
    // Hidden variables are the blueprint's own; a request cannot set them.
    const supplied = variable.hidden ? undefined : provided[variable.key];
    const fallback = variable.default === null ? undefined : String(variable.default);
    const schedule = valheimSchedule(blueprint.key, variable.key, supplied ?? fallback ?? '');
    if (schedule) {
      if (schedule.problem) errors.add(`variables.${variable.key}`, schedule.problem);
      else values[variable.key] = schedule.value;
      continue;
    }
    const raw = supplied !== undefined && supplied !== '' ? supplied : fallback;

    if (raw === undefined || raw === '') {
      if (variable.required)
        errors.add(`variables.${variable.key}`, `${variable.label} is required.`);
      continue;
    }

    if (blueprint.key === 'minecraft-java' && variable.key === 'MEMORY') {
      const problem = minecraftHeapProblem(raw, memoryMb, previousHeap);
      if (problem) errors.add('variables.MEMORY', problem);
      // An unchanged byte count predates the blueprint's explicit-unit rule.
      else values[variable.key] = raw;
      continue;
    }
    const value = validateOne(variable, raw, blueprint.key, errors, log);
    if (value !== null) values[variable.key] = value;
  }

  if (blueprint.key === 'minecraft-bedrock') {
    checkBedrockSettings(
      values,
      (key, message) => errors.add(`variables.${key}`, message),
      previousVariables,
    );
  }
  errors.throwIfAny();
  return values;
}

// ---------------------------------------------------------------------------
// Limits and placement
// ---------------------------------------------------------------------------

function resolveLimits(
  blueprint: Blueprint,
  requested: Partial<ResourceLimits> | undefined,
): ResourceLimits {
  return {
    memoryMb: requested?.memoryMb ?? blueprint.recommendedMemoryMb,
    // The blueprint declares what the game needs on disk; there is no second, larger
    // "recommended" figure to fall back on.
    diskMb: requested?.diskMb ?? blueprint.minDiskMb,
    // 0 is "no quota", which is the right default for a self-hosted box: capping CPU on
    // a machine with spare cores only makes the game stutter.
    cpuCores: requested?.cpuCores ?? 0,
    swapMb: requested?.swapMb ?? 0,
    ioWeight: requested?.ioWeight ?? 500,
  };
}

/** Field-level so the create form can highlight the input, and it names the minimum. */
function assertMeetsBlueprintMinimums(blueprint: Blueprint, limits: ResourceLimits): void {
  const errors = new FieldErrors();
  if (limits.memoryMb < blueprint.minMemoryMb) {
    errors.add(
      'limits.memoryMb',
      `${blueprint.name} needs at least ${formatMegabytes(blueprint.minMemoryMb)} of memory.`,
    );
  }
  if (limits.diskMb < blueprint.minDiskMb) {
    errors.add(
      'limits.diskMb',
      `${blueprint.name} needs at least ${formatMegabytes(blueprint.minDiskMb)} of disk.`,
    );
  }
  errors.throwIfAny();
}

interface NodeUsage {
  memoryMb: number;
  diskMb: number;
}

async function usageOfNode(
  nodeId: string,
  excludeServerId?: string,
  db: Prisma.TransactionClient = prisma,
): Promise<NodeUsage> {
  const totals = await db.server.aggregate({
    where: excludeServerId ? { nodeId, id: { not: excludeServerId } } : { nodeId },
    _sum: { memoryMb: true, diskMb: true },
  });
  return { memoryMb: totals._sum.memoryMb ?? 0, diskMb: totals._sum.diskMb ?? 0 };
}

function capacityOf(node: NodeRow): NodeUsage {
  // Overcommit applies to memory only. Disk is not reclaimable the way idle RAM is —
  // overselling it means a game server dies mid-write instead of swapping.
  return {
    memoryMb: Math.floor(node.memoryTotalMb * node.overcommitRatio),
    diskMb: node.diskTotalMb,
  };
}

function capacityProblem(node: NodeRow, used: NodeUsage, limits: NodeUsage, previous?: NodeUsage) {
  const capacity = capacityOf(node);
  // A node can already be over capacity after a resize. Allow reductions
  // and edits that do not increase demand on the exhausted resource.
  for (const key of ['memoryMb', 'diskMb'] as const) {
    if (previous && limits[key] <= previous[key]) continue;
    const remaining = Math.max(0, capacity[key] - used[key]);
    if (limits[key] > remaining) {
      const kind = key === 'memoryMb' ? 'memory' : 'disk';
      return `${node.name} has ${formatMegabytes(remaining)} of ${kind} left, and this server needs ${formatMegabytes(limits[key])}.`;
    }
  }
  return null;
}

async function checkReservation(
  tx: Prisma.TransactionClient,
  nodeId: string,
  limits: NodeUsage,
  previous?: ServerRecord,
) {
  const node = await tx.node.findUnique({ where: { id: nodeId } });
  if (!node) throw notFound('node');
  const problem = capacityProblem(
    node,
    await usageOfNode(nodeId, previous?.id, tx),
    limits,
    previous,
  );
  if (problem)
    throw new PlatterError('insufficient_resources', problem + ' Refresh capacity and try again.', {
      retryable: true,
    });
  return node;
}

/**
 * Placement: the caller's node if they named one, otherwise the node with the most free
 * memory among those with room for both limits.
 */
async function selectNode(nodeId: string | undefined, limits: ResourceLimits): Promise<NodeRow> {
  if (nodeId !== undefined) {
    const node = await prisma.node.findUnique({ where: { id: nodeId } });
    if (!node) throw validationFailed({ nodeId: ['That node does not exist.'] });
    const problem = capacityProblem(node, await usageOfNode(node.id), limits);
    if (problem) throw new PlatterError('insufficient_resources', problem);
    return node;
  }

  const nodes = await prisma.node.findMany({ where: { status: { not: 'offline' } } });
  if (nodes.length === 0) {
    throw new PlatterError('service_unavailable', 'No node is available to run servers yet.');
  }

  const candidates = await Promise.all(
    nodes.map(async (node) => {
      const used = await usageOfNode(node.id);
      return {
        node,
        problem: capacityProblem(node, used, limits),
        freeMemoryMb: capacityOf(node).memoryMb - used.memoryMb,
      };
    }),
  );
  candidates.sort((left, right) => right.freeMemoryMb - left.freeMemoryMb);

  const best = candidates.find(({ problem }) => !problem);
  if (!best)
    throw new PlatterError(
      'insufficient_resources',
      candidates[0]?.problem ?? 'No node has enough free memory and disk.',
    );
  return best.node;
}

// ---------------------------------------------------------------------------
// Modrinth pack selection
// ---------------------------------------------------------------------------

/** Derived from a verified release by the human-facing routes, never from raw variables. */
export interface ModrinthPackPin {
  projectId: string;
  versionId: string;
  loader: string;
  gameVersion: string;
}

const MODRINTH_FIELDS = ['MODRINTH_MODPACK', 'MODRINTH_VERSION', 'MODRINTH_LOADER'];

function pinnedVariables(
  values: Record<string, string>,
  pin: ModrinthPackPin,
): Record<string, string> {
  // The image interprets anything other than an eight-character ID as a version
  // number or selector. An empty field falls back to the latest release.
  if (
    !modpackProjectIdSchema.safeParse(pin.projectId).success ||
    !modpackVersionIdSchema.safeParse(pin.versionId).success ||
    !pin.loader ||
    !pin.gameVersion ||
    ['LATEST', 'SNAPSHOT'].includes(pin.gameVersion)
  ) {
    throw badRequest('Choose a specific Modrinth release, loader and Minecraft version.');
  }
  // Preserve a compatible runtime chosen for the pack's mods across upgrades.
  const choices = modpackJavaVersions(pin.gameVersion);
  const selected = values['JAVA_VERSION'];
  return {
    ...values,
    MODRINTH_MODPACK: pin.projectId,
    MODRINTH_VERSION: pin.versionId,
    MODRINTH_LOADER: pin.loader,
    VERSION: pin.gameVersion,
    JAVA_VERSION: selected && choices.includes(selected) ? selected : choices[0],
  };
}

/**
 * A start already rebuilds the container around the existing data directory. Staging
 * needs just one conditional write. Never reinstall, edit files or start the game here.
 */
export async function stageModrinthPack(
  server: ServerRecord,
  pin: ModrinthPackPin,
  log: FastifyBaseLogger,
  actor: PackActor,
  signal?: AbortSignal,
): Promise<Server> {
  const { row, blueprint, held } = await withStoppedServer(server.id, async (fresh) => {
    const changed = () => conflict('The server settings changed. Review the modpack again.');
    if (
      fresh.variables !== server.variables ||
      fresh.nodeId !== server.nodeId ||
      fresh.ownerId !== server.ownerId
    )
      throw changed();
    const stored = parseServerVariables(fresh.variables, fresh.id, log);
    if (fresh.blueprintKey !== 'minecraft-java' || detectModpack(stored)?.source !== 'modrinth') {
      throw badRequest(
        'Only Minecraft Java servers running a Modrinth pack can change its version.',
      );
    }
    const blueprint = await getBlueprint(fresh.blueprintKey);
    // Older rows can use a slug, a URL or a mixed-case type. Keep reading them until
    // the operator chooses a verified release and writes canonical values.
    const values = resolveVariables(
      blueprint,
      {
        ...pinnedVariables(stored, pin),
        TYPE: 'MODRINTH',
      },
      log,
      fresh.memoryMb,
      { value: stored['MEMORY'], memoryMb: fresh.memoryMb },
    );
    return writeTransaction(async (tx) => {
      signal?.throwIfAborted();
      const held = await assertPackAccess(fresh, actor, PACK_WRITE_PERMISSIONS, log, tx);
      signal?.throwIfAborted();
      const result = await tx.server.updateMany({
        where: {
          id: server.id,
          ownerId: server.ownerId,
          containerId: fresh.containerId,
          memoryMb: fresh.memoryMb,
          nodeId: fresh.nodeId,
          blueprintKey: fresh.blueprintKey,
          suspended: false,
          status: fresh.status,
          variables: fresh.variables,
        },
        data: { variables: JSON.stringify(values), modpackBoot: stagedPack(values) },
      });
      if (result.count !== 1) throw changed();
      await retireWatch(tx, server.id);
      // The response must reflect the same settings and permissions as
      // the committed write, even if ownership changes during the audit.
      const row = await tx.server.findUniqueOrThrow({
        where: { id: server.id },
        include: { allocations: true },
      });
      return { row, blueprint, held };
    });
  });
  return toServerDto(row, blueprint, await connectStringFor(row), held, log);
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

/**
 * Runs the install without holding the response open. Failures land on the server's
 * status through the lifecycle service, so the only thing left to do here is make sure a
 * rejected promise is never unhandled.
 */
function startInstall(serverId: string, log: FastifyBaseLogger): void {
  void installServer(serverId).catch((error: unknown) => {
    log.error({ err: error, serverId }, 'install could not be started');
  });
}

/**
 * Undoes a partially created server. Each step is independently guarded: a rollback that
 * throws would replace the real failure with its own, and the operator would be told the
 * wrong thing about why their server was not created.
 */
async function rollbackCreate(serverId: string, log: FastifyBaseLogger): Promise<void> {
  try {
    await releasePorts(serverId);
  } catch (error) {
    log.error({ err: error, serverId }, 'could not release ports while rolling back a create');
  }
  try {
    await prisma.server.delete({ where: { id: serverId } });
  } catch (error) {
    log.error(
      { err: error, serverId },
      'could not remove the server row while rolling back a create',
    );
  }
}

export async function createServer(
  input: CreateServerRequest,
  owner: Pick<AuthenticatedUser, 'id' | 'role'>,
  log: FastifyBaseLogger,
  pin?: ModrinthPackPin,
  permissions: Iterable<ServerPermission> = ALL_SERVER_PERMISSIONS,
): Promise<Server> {
  let blueprint: Blueprint;
  try {
    blueprint = await getBlueprint(input.blueprintKey);
  } catch (error) {
    // A missing blueprint is a bad field on a form, not a missing page.
    if (error instanceof PlatterError && error.code === 'not_found') {
      throw validationFailed({ blueprintKey: ['No blueprint with that key is installed.'] });
    }
    throw error;
  }

  const limits = resolveLimits(blueprint, input.limits);
  assertMeetsBlueprintMinimums(blueprint, limits);
  const variables = resolveVariables(
    blueprint,
    pin ? pinnedVariables(input.variables, pin) : input.variables,
    log,
    limits.memoryMb,
  );
  const isJava = blueprint.key === 'minecraft-java';
  const isPack = isJava && variables['TYPE'] === 'MODRINTH';
  if (isPack && !pin) {
    throw forbidden('Select and confirm the Modrinth pack in the Platter web interface.');
  }
  if (!isPack && (pin || (isJava && MODRINTH_FIELDS.some((key) => variables[key])))) {
    throw badRequest('Modrinth pack settings require the Modrinth server type.');
  }
  const node = await selectNode(input.nodeId, limits);
  // Files are available as soon as creation returns, even if the operator
  // defers installation to prepare an existing world.
  await getDriverForNode(node).assertDataMount();

  const udpOnly =
    blueprint.key === 'minecraft-bedrock' &&
    bedrockTransport(variables['VERSION'] ?? 'LATEST') !== 'nethernet';
  if (udpOnly && input.ports['signal'] !== undefined)
    throw validationFailed({
      'ports.signal': ['Choose a current Bedrock version to publish TCP.'],
    });
  const allocations = await allocatePorts(
    node.id,
    input.ports,
    udpOnly ? blueprint.ports.filter((row) => row.name === 'game') : blueprint.ports,
    blueprint.key,
    node,
  );

  const serverId = newId('srv');
  // A provisioning row is visible to other requests before the first install is
  // queued. Keep it busy throughout so it cannot be mistaken for a deferred install.
  return withServerLock(serverId, async () => {
    try {
      // The initial placement preceded port probes and mount checks. Only
      // the database transaction may reserve capacity and claim these ports.
      await writeTransaction(async (tx) => {
        const current = await checkReservation(tx, node.id, limits);
        // Neither an earlier engine's mount proof nor an obsolete automatic
        // port selection can authorize a new assignment.
        if (
          current.driver !== node.driver ||
          current.endpoint !== node.endpoint ||
          current.portRangeStart !== node.portRangeStart ||
          current.portRangeEnd !== node.portRangeEnd
        ) {
          throw new PlatterError(
            'conflict',
            'The node or its port range changed during placement. Refresh and try again.',
            { retryable: true },
          );
        }
        await tx.server.create({
          data: {
            id: serverId,
            name: input.name,
            description: input.description,
            blueprintKey: blueprint.key,
            nodeId: node.id,
            ownerId: owner.id,
            status: 'provisioning',
            memoryMb: limits.memoryMb,
            diskMb: limits.diskMb,
            cpuCores: limits.cpuCores,
            swapMb: limits.swapMb,
            ioWeight: limits.ioWeight,
            variables: JSON.stringify(variables),
            ...(isPack && { modpackBoot: stagedPack(variables) }),
            autoStart: input.autoStart,
            autoRestart: input.autoRestart,
          },
        });

        await claimAllocations(tx, serverId, allocations);
      });
    } catch (error) {
      await releaseReservations(allocations).catch((cause: unknown) => {
        log.error(
          { err: cause, serverId },
          'could not release unclaimed ports after a failed reservation',
        );
      });
      throw error;
    }

    // Everything from here on has a created row behind it, so every failure has to undo it.
    try {
      const created = await prisma.server.findUnique({
        where: { id: serverId },
        include: { allocations: true },
      });
      if (!created) throw notFound('server');

      // A creator owns the new server but may be using a limited API key.
      const dto = toServerDto(
        created,
        blueprint,
        await connectStringFor(created),
        permissions,
        log,
      );
      // Create only a fresh leaf after all fallible database work. Never
      // silently adopt a pre-existing world or a link left at this ID.
      await mkdir(config.serversDir, { recursive: true });
      if (!(await lstat(config.serversDir)).isDirectory()) {
        throw conflict('The server storage root must be a directory. Check the data mount.');
      }
      await mkdir(serverDataDir(serverId));
      if (input.startOnCreate) startInstall(serverId, log);
      return dto;
    } catch (error) {
      await rollbackCreate(serverId, log);
      throw error;
    }
  });
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

/**
 * Ignore placeholders echoed from a previous read, including one with fewer permissions.
 *
 * Reads see `[redacted]`, so any form that round-trips its whole variable map submits that
 * string for a password the user never touched. Taking it literally would set the RCON
 * password to the word "[redacted]" the first time anyone saved an unrelated field. The
 * check lives here rather than in the client because every client has the same problem.
 */
function withoutEchoedSecrets(
  submitted: Record<string, string>,
  blueprint: Blueprint,
): Record<string, string> {
  const secrets = isSecretKeyFor(blueprint);
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(submitted)) {
    // An echoed placeholder is never a replacement credential or player name,
    // even if another operator has since cleared that field.
    if (value === REDACTED_VALUE && (PLAYER_LIST_KEYS.has(key) || secrets(key))) continue;
    kept[key] = value;
  }
  return kept;
}

function settingsPatch(
  server: ServerRecord,
  input: UpdateServerRequest,
  blueprint: Blueprint | null,
  log: FastifyBaseLogger,
) {
  const data: Prisma.ServerUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description;
  if (input.autoStart !== undefined) data.autoStart = input.autoStart;
  if (input.autoRestart !== undefined) data.autoRestart = input.autoRestart;

  const checksHeap =
    server.blueprintKey === 'minecraft-java' && Boolean(input.variables || input.limits);
  const stored =
    input.variables || checksHeap ? parseServerVariables(server.variables, server.id, log) : {};
  const previousHeap = { value: stored['MEMORY'], memoryMb: server.memoryMb };

  const limits = input.limits ? { ...toLimits(server), ...input.limits } : undefined;
  if (limits) {
    if (checksHeap && !input.variables) {
      const problem = minecraftHeapProblem(previousHeap.value, limits.memoryMb, previousHeap);
      if (problem) throw validationFailed({ 'limits.memoryMb': [problem] });
    }
    if (blueprint) assertMeetsBlueprintMinimums(blueprint, limits);
    for (const key of LIMIT_FIELDS) {
      if (input.limits?.[key] !== undefined) data[key] = limits[key];
    }
  }

  if (input.variables) {
    if (!blueprint) {
      throw conflict('That blueprint is no longer installed, so its settings cannot be changed.');
    }
    // Merged with what is stored: a form that only submits the fields it rendered must
    // not silently clear the variables it did not.
    const merged = { ...stored, ...withoutEchoedSecrets(input.variables, blueprint) };
    if (blueprint.key === 'minecraft-java') {
      // Older rows can use the image's case-insensitive spelling. A runtime-only
      // repair must pass blueprint validation without changing the pack or pin.
      for (const variables of [stored, merged]) {
        if (variables['TYPE']?.trim().toUpperCase() !== 'MODRINTH') continue;
        variables['TYPE'] = 'MODRINTH';
        const loader = variables['MODRINTH_LOADER'];
        if (loader) variables['MODRINTH_LOADER'] = loader.trim().toLowerCase();
      }
    }
    const values = resolveVariables(
      blueprint,
      merged,
      log,
      input.limits?.memoryMb ?? server.memoryMb,
      previousHeap,
      stored,
    );
    if (blueprint.key === 'minecraft-java') {
      const pack = stored['TYPE'] === 'MODRINTH' || values['TYPE'] === 'MODRINTH';
      if (
        MODRINTH_FIELDS.some((key) => (values[key] ?? '') !== (stored[key] ?? '')) ||
        (pack &&
          (values['TYPE'] !== stored['TYPE'] ||
            values['VERSION'] !== (stored['VERSION'] || 'LATEST')))
      ) {
        throw forbidden('Use the Modrinth pack controls to change the server pack or version.');
      }
      if (pack) {
        const choices = modpackJavaVersions(values['VERSION'] ?? '');
        if (!choices.includes(values['JAVA_VERSION'] ?? '')) {
          throw validationFailed({
            'variables.JAVA_VERSION': [
              `Choose Java ${choices.join(' or ')} for this Modrinth pack.`,
            ],
          });
        }
      }
    }
    data.variables = JSON.stringify(values);
  }

  return { data, limits };
}

const LIMIT_FIELDS = ['memoryMb', 'diskMb', 'cpuCores', 'swapMb', 'ioWeight'] as const;

function assertEditCurrent(seen: ServerRecord, row: ServerRecord, input: UpdateServerRequest) {
  // Reject overlapping edits, including the Java heap and its container memory
  // budget. Unrelated fields are merged from the transaction's current row.
  const heap = row.blueprintKey === 'minecraft-java' && (input.variables || input.limits);
  const labels = ['name', 'description', 'autoStart', 'autoRestart'] as const;
  if (
    (input.expectedSettingsRevision !== undefined &&
      !constantTimeEqual(input.expectedSettingsRevision, settingsRevision(row))) ||
    seen.blueprintKey !== row.blueprintKey ||
    (input.limits && seen.nodeId !== row.nodeId) ||
    ((input.variables || heap) && seen.variables !== row.variables) ||
    (heap && seen.memoryMb !== row.memoryMb) ||
    labels.some((key) => input[key] !== undefined && seen[key] !== row[key]) ||
    LIMIT_FIELDS.some((key) => input.limits?.[key] !== undefined && seen[key] !== row[key])
  )
    throw conflict('The server settings changed. Refresh before saving again.');
}

export async function updateServer(
  server: ServerRecord,
  input: UpdateServerRequest,
  authority: AuthContext | Iterable<ServerPermission>,
  log: FastifyBaseLogger,
): Promise<Server> {
  const blueprint = await findBlueprint(server.blueprintKey, log);
  const save = () =>
    writeTransaction(async (tx) => {
      const current = await tx.server.findUnique({ where: { id: server.id } });
      if (!current) throw notFound('server');
      let permissions: Iterable<ServerPermission>;
      // REST supplies the original credential. A scope or collaborator grant
      // may have disappeared while this request waited for the database.
      if ('via' in authority) {
        const live = await liveActor(tx, authority);
        assertScope(live, 'server.update');
        const held = await serverPermissionsFor(current, live.user, log, tx);
        if (!held?.has('server.update'))
          throw forbidden('You do not have permission to do that on this server.');
        const scopes = live.scopes;
        permissions = scopes ? [...held].filter((key) => scopes.has(key)) : held;
      } else {
        permissions = authority;
      }
      // Changing the advertised address redirects players. Port managers
      // must also be able to edit this server's current settings.
      if (
        current.blueprintKey === 'minecraft-bedrock' &&
        input.variables?.['SERVER_PUBLIC_IP'] !== undefined &&
        input.variables['SERVER_PUBLIC_IP'] !==
          (parseServerVariables(current.variables, current.id, log)['SERVER_PUBLIC_IP'] ?? '')
      ) {
        const held = new Set(permissions);
        if (!held.has('settings.write') || !held.has('server.view'))
          throw forbidden(
            'Changing the Bedrock address requires permission to view the server and edit its ports.',
          );
        if (input.expectedSettingsRevision === undefined)
          throw conflict('Refresh the server settings before changing the Bedrock address.');
        permissions = held;
      }
      assertEditCurrent(server, current, input);
      const { data, limits } = settingsPatch(current, input, blueprint, log);
      if (limits && (limits.memoryMb > current.memoryMb || limits.diskMb > current.diskMb)) {
        await checkReservation(tx, current.nodeId, limits, current);
      }
      const updated = await tx.server.update({
        where: { id: current.id },
        data,
        include: { allocations: true },
      });
      return { updated, permissions };
    });
  // A launch must not capture part of an edit. A restore's byte budget must
  // stay valid through publication. Label and policy changes need neither lock.
  const { updated, permissions } = await (input.variables || input.limits
    ? withIdleServerLock(server.id, () => (input.limits ? withDataEdit(server.id, save) : save()))
    : save());
  return toServerDto(updated, blueprint, await connectStringFor(updated), permissions, log);
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

// Separate from fleet sampling so a large capacity view cannot consume
// every live slot. Allow the console's next five-second poll to proceed.
const statsUsage = workerPool(16, 32, 'Live server readings are busy.');
const statsPlayers = workerPool(4, 16, 'Live player readings are busy.');
const liveStats = sharedSnapshot<{
  usage: ContainerUsage | null;
  disk: Awaited<ReturnType<typeof liveDiskUsage>>;
  players: Awaited<ReturnType<typeof getPlayerCount>>;
}>(4000);

export async function getServerStats(
  server: ServerRecord,
  client?: AbortSignal,
): Promise<ServerStats> {
  client?.throwIfAborted();
  const status = presentStatus(server);
  const driver = await getDriver(server.nodeId);
  const identity = JSON.stringify([
    server.id,
    server.createdAt,
    server.containerId,
    server.startedAt,
    status,
  ]);
  const { usage, disk, players } = await liveStats(driver, identity, client, async (signal) => {
    const [usage, disk, players] = await Promise.all([
      measured(
        statsUsage(() => driver.usage(server.id, signal), signal),
        signal,
      ),
      liveDiskUsage(driver, [server], signal),
      status === 'running' && server.blueprintKey === 'minecraft-java'
        ? measured(
            statsPlayers(() => getPlayerCount(server.id, signal), signal),
            signal,
          )
        : null,
    ]);
    return { usage, disk, players };
  });

  const startedAt = server.startedAt;
  const uptimeSeconds =
    status === 'running' && startedAt
      ? Math.max(0, Math.floor((Date.now() - startedAt.getTime()) / 1000))
      : 0;

  return {
    serverId: server.id,
    status,
    usageAvailable: usage !== null,
    cpuPercent: usage?.cpuPercent ?? null,
    memoryBytes: usage?.memoryBytes ?? 0,
    memoryLimitBytes: usage?.memoryLimitBytes ?? server.memoryMb * 1024 * 1024,
    diskBytes: disk.bytes,
    diskUsageAvailable: disk.available,
    networkRxBytes: usage?.networkRxBytes ?? 0,
    networkTxBytes: usage?.networkTxBytes ?? 0,
    uptimeSeconds,
    playersOnline: players?.online ?? null,
    playersMax: players?.max ?? null,
    sampledAt: (usage?.sampledAt ?? new Date()).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Console input
// ---------------------------------------------------------------------------

/**
 * Console input is written to the container's stdin, where a newline ends the command —
 * so a value containing one is two commands, and the second was never authorised or
 * audited. Rejected rather than trimmed for exactly that reason.
 */
export function assertSendableCommand(server: ServerRecord, command: string): void {
  assertConsoleInput(server.blueprintKey);
  if (/[\r\n]/.test(command)) throw badRequest('A console command cannot span multiple lines.');
  if (command.trim().length === 0) throw badRequest('Enter a command to send.');

  const status = presentStatus(server);
  if (status !== 'running') {
    throw new PlatterError(
      'invalid_state',
      `${server.name} is ${status}, so it cannot take a command.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Subusers
// ---------------------------------------------------------------------------

const SUBUSER_INCLUDE = {
  user: {
    select: { id: true, email: true, username: true, displayName: true, avatarColor: true },
  },
} as const;

interface SubuserRowWithUser {
  id: string;
  permissions: string;
  createdAt: Date;
  serverId: string;
  user: { id: string; email: string; username: string; displayName: string; avatarColor: string };
}

function toSubuser(row: SubuserRowWithUser, log?: FastifyBaseLogger): ServerSubuser {
  return {
    id: row.id,
    userId: row.user.id,
    email: row.user.email,
    username: row.user.username,
    displayName: row.user.displayName,
    avatarColor: row.user.avatarColor,
    permissions: parseServerPermissions(row.permissions, row.serverId, log),
    createdAt: row.createdAt.toISOString(),
  };
}

// Scope checks happen at the route. Sample ownership and account state
// with the grant itself, so a change of owner cannot leave an in-flight
// edit authorized by the previous owner.
type ManagedServer = Pick<ServerRecord, 'id' | 'ownerId'>;

async function withCollaboratorAdmin<T>(
  server: ManagedServer,
  actorId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return writeTransaction(async (tx) => {
    const current = await tx.server.findUnique({
      where: { id: server.id },
      select: { ownerId: true },
    });
    if (!current) throw notFound('server');
    if (current.ownerId !== server.ownerId)
      throw conflict('Server ownership changed. Refresh access and try again.');
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { role: true, suspended: true },
    });
    const role = USER_ROLES.find((value) => value === actor?.role);
    if (
      !actor ||
      actor.suspended ||
      !role ||
      (actorId !== current.ownerId && !roleAtLeast(role, 'admin'))
    )
      throw forbidden('Only the server owner or an administrator can manage access.');
    return work(tx);
  });
}

export async function listSubusers(
  server: ManagedServer,
  actorId: string,
  log?: FastifyBaseLogger,
): Promise<ServerSubuser[]> {
  return withCollaboratorAdmin(server, actorId, async (tx) => {
    const rows = await tx.serverSubuser.findMany({
      where: { serverId: server.id },
      include: SUBUSER_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => toSubuser(row, log));
  });
}

/** De-duplicated and ordered like `SERVER_PERMISSIONS`, so stored grants compare equal. */
function normalisePermissions(permissions: readonly ServerPermission[]): ServerPermission[] {
  const granted = new Set(permissions);
  return SERVER_PERMISSIONS.filter((permission) => granted.has(permission));
}

export async function addSubuser(
  server: ManagedServer,
  actorId: string,
  email: string,
  permissions: readonly ServerPermission[],
  log?: FastifyBaseLogger,
): Promise<ServerSubuser> {
  return withCollaboratorAdmin(server, actorId, async (tx) => {
    const user = await tx.user.findUnique({
      where: { email },
      select: { id: true, suspended: true },
    });
    if (!user) throw validationFailed({ email: ['No Platter account uses that email.'] });
    if (user.suspended) throw validationFailed({ email: ['That account is suspended.'] });
    if (user.id === server.ownerId)
      throw badRequest('The owner already has full access to this server.');

    try {
      const row = await tx.serverSubuser.create({
        data: {
          id: newId('sub'),
          serverId: server.id,
          userId: user.id,
          permissions: JSON.stringify(normalisePermissions(permissions)),
        },
        include: SUBUSER_INCLUDE,
      });
      return toSubuser(row, log);
    } catch (error) {
      if (isPrismaKnownError(error) && error.code === 'P2002') throw alreadyExists('collaborator');
      throw error;
    }
  });
}

// Unlike a display projection, a replacement must account for every stored
// grant. Unknown values might belong to a newer version of the panel.
function confirmPermissions(raw: string, expected: UpdateSubuserRequest['expectedPermissions']) {
  let current: unknown;
  try {
    current = JSON.parse(raw);
  } catch {
    current = null;
  }
  if (!Array.isArray(current) || !current.every(isServerPermission)) {
    throw conflict(
      'This panel cannot read every saved permission. Check the panel version or remove access to revoke all permissions.',
    );
  }
  if (expected === undefined) return;
  const held = new Set(current);
  const wanted = new Set(expected);
  if (held.size !== wanted.size || expected.some((value) => !held.has(value))) {
    throw conflict(
      'Access changed since you opened this form. Reload access and review the current permissions.',
    );
  }
}

export async function updateSubuser(
  server: ManagedServer,
  actorId: string,
  subuserId: string,
  input: UpdateSubuserRequest,
  log?: FastifyBaseLogger,
): Promise<ServerSubuser> {
  return withCollaboratorAdmin(server, actorId, async (tx) => {
    const where = { id: subuserId, serverId: server.id };
    const existing = await tx.serverSubuser.findUnique({ where, select: { permissions: true } });
    if (!existing) throw notFound('collaborator');
    confirmPermissions(existing.permissions, input.expectedPermissions);
    const row = await tx.serverSubuser.update({
      where,
      data: { permissions: JSON.stringify(normalisePermissions(input.permissions)) },
      include: SUBUSER_INCLUDE,
    });
    return toSubuser(row, log);
  });
}

export async function removeSubuser(
  server: ManagedServer,
  actorId: string,
  subuserId: string,
): Promise<{ userId: string; email: string }> {
  return withCollaboratorAdmin(server, actorId, async (tx) => {
    const where = { id: subuserId, serverId: server.id };
    const existing = await tx.serverSubuser.findUnique({ where, include: SUBUSER_INCLUDE });
    if (!existing) throw notFound('collaborator');
    await tx.serverSubuser.delete({ where });
    return { userId: existing.user.id, email: existing.user.email };
  });
}
