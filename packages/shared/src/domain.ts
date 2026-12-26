/**
 * Core domain vocabulary for Platter.
 *
 * Everything in this file is transport-agnostic: the API, the web client and the
 * orchestration drivers all agree on these names, so a status string never has to be
 * translated at a boundary.
 */

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

/**
 * The lifecycle of a game server, from "the user pressed create" to "the volume is gone".
 *
 * `installing` covers the blueprint's install script (downloading the game files);
 * `crashed` is distinct from `offline` because it is an *unexpected* exit and drives
 * auto-restart plus AI crash triage.
 */
export const SERVER_STATUSES = [
  'provisioning',
  'installing',
  'install_failed',
  'offline',
  'starting',
  'running',
  'stopping',
  'restarting',
  'crashed',
  'suspended',
  'deleting',
] as const;

export type ServerStatus = (typeof SERVER_STATUSES)[number];

/** Statuses in which the container is expected to exist and be doing something. */
export const ACTIVE_SERVER_STATUSES: readonly ServerStatus[] = [
  'installing',
  'starting',
  'running',
  'stopping',
  'restarting',
];

/** Statuses that are transient — the UI shows a spinner and polls/streams for change. */
export const TRANSITIONAL_SERVER_STATUSES: readonly ServerStatus[] = [
  'provisioning',
  'installing',
  'starting',
  'stopping',
  'restarting',
  'deleting',
];

/** A server in one of these states cannot accept power actions or console input. */
export const LOCKED_SERVER_STATUSES: readonly ServerStatus[] = [
  'provisioning',
  'installing',
  'deleting',
  'suspended',
];

export function isTransitional(status: ServerStatus): boolean {
  return TRANSITIONAL_SERVER_STATUSES.includes(status);
}

export function isLocked(status: ServerStatus): boolean {
  return LOCKED_SERVER_STATUSES.includes(status);
}

// ---------------------------------------------------------------------------
// Power actions
// ---------------------------------------------------------------------------

export const POWER_ACTIONS = ['start', 'stop', 'restart', 'kill'] as const;
export type PowerAction = (typeof POWER_ACTIONS)[number];

/**
 * Which power actions are legal from a given status.
 *
 * The API enforces this table so the UI and the scheduler can never drive the
 * orchestrator into an impossible transition (e.g. starting a server mid-install).
 */
export const ALLOWED_POWER_ACTIONS: Record<ServerStatus, readonly PowerAction[]> = {
  // A server created with `startOnCreate: false` sits here with no container and no data
  // directory. `start` is what installs it and boots it — without that this status is a
  // dead end reachable straight from the create endpoint, with only `delete` out of it.
  provisioning: ['start'],
  installing: ['kill'],
  // Same reasoning as `provisioning`, one status over: a start here re-runs the install,
  // which is idempotent and resumable. Leaving this empty made `install_failed` a dead end
  // whose only exit was `POST /reinstall`, gated on `server.update` — so a collaborator
  // granted exactly "you may run this server" had no legal action at all on a server whose
  // install fell over.
  install_failed: ['start'],
  offline: ['start'],
  starting: ['stop', 'kill'],
  running: ['stop', 'restart', 'kill'],
  stopping: ['kill'],
  restarting: ['kill'],
  crashed: ['start'],
  suspended: [],
  deleting: [],
};

export function canPerformPowerAction(status: ServerStatus, action: PowerAction): boolean {
  return ALLOWED_POWER_ACTIONS[status].includes(action);
}

/** The status a server enters the moment a power action is accepted. */
export const POWER_ACTION_TARGET_STATUS: Record<PowerAction, ServerStatus> = {
  start: 'starting',
  stop: 'stopping',
  restart: 'restarting',
  kill: 'stopping',
};

// ---------------------------------------------------------------------------
// Roles & permissions
// ---------------------------------------------------------------------------

/**
 * Global roles. Per-server access is granted separately via server subusers, so a
 * `member` sees only the servers they own or have been invited to.
 */
export const USER_ROLES = ['owner', 'admin', 'member'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ROLE_RANK: Record<UserRole, number> = { owner: 3, admin: 2, member: 1 };

export function roleAtLeast(role: UserRole, minimum: UserRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export const POWER_PERMISSIONS = ['power.start', 'power.stop', 'power.restart'] as const;

/** Restart is a distinct grant. Kill is a forced stop. */
export const POWER_ACTION_PERMISSION = {
  start: 'power.start',
  stop: 'power.stop',
  restart: 'power.restart',
  kill: 'power.stop',
} as const satisfies Record<PowerAction, (typeof POWER_PERMISSIONS)[number]>;

/**
 * Fine-grained per-server permissions handed to subusers. Owners and admins
 * implicitly hold all of them.
 */
export const SERVER_PERMISSIONS = [
  'server.view',
  'server.update',
  'server.delete',
  ...POWER_PERMISSIONS,
  'players.read',
  'console.read',
  'console.write',
  'files.read',
  'files.write',
  'files.delete',
  'backups.read',
  'backups.create',
  'backups.restore',
  'backups.delete',
  'schedules.read',
  'schedules.write',
  'settings.read',
  'settings.write',
  'ai.use',
] as const;

export type ServerPermission = (typeof SERVER_PERMISSIONS)[number];

/**
 * Scopes that have no per-server analogue. Everything else in the API-key vocabulary is a
 * `ServerPermission`, reused verbatim: a key must not be grantable something a subuser
 * could not be granted, and one list is easier to reason about than two that drift.
 */
export const GLOBAL_SCOPES = ['server.create', 'audit.read'] as const;
export type GlobalScope = (typeof GLOBAL_SCOPES)[number];

/**
 * What an API key can be restricted to. Enforced identically on MCP and on REST — a key
 * that cannot stop a server over one surface must not be able to stop it over the other.
 */
export const API_KEY_SCOPES = [...SERVER_PERMISSIONS, ...GLOBAL_SCOPES] as const;
export type ApiKeyScope = ServerPermission | GlobalScope;

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return typeof value === 'string' && (API_KEY_SCOPES as readonly string[]).includes(value);
}

/** New invitations start with the server overview. Existing grants are stored explicitly. */
export const DEFAULT_SUBUSER_PERMISSIONS: readonly ServerPermission[] = ['server.view'];

/** Opt-in operational access, including moderation lists, file and backup downloads. */
export const RUN_SUBUSER_PERMISSIONS: readonly ServerPermission[] = [
  'server.view',
  'players.read',
  'power.start',
  'power.stop',
  'power.restart',
  'console.read',
  'console.write',
  'files.read',
  'backups.read',
  'schedules.read',
  'settings.read',
];

// ---------------------------------------------------------------------------
// Backups & schedules
// ---------------------------------------------------------------------------

export const BACKUP_STATUSES = ['pending', 'running', 'completed', 'failed', 'restoring'] as const;
export type BackupStatus = (typeof BACKUP_STATUSES)[number];

export const SCHEDULE_ACTIONS = ['start', 'stop', 'restart', 'backup', 'command'] as const;
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

/**
 * The permission a schedule's action needs, on top of `schedules.write`.
 *
 * A schedule is a stored, replayable instruction to do something to a server, so creating
 * one has to cost what doing that thing costs. Without this table `schedules.write` is a
 * universal escalation: the executor runs with no principal, so a collaborator who could
 * not type `op me` into the console could still schedule it and press "run now".
 */
export const SCHEDULE_ACTION_PERMISSION: Record<ScheduleAction, ServerPermission> = {
  start: 'power.start',
  stop: 'power.stop',
  restart: 'power.restart',
  backup: 'backups.create',
  command: 'console.write',
};

// ---------------------------------------------------------------------------
// Nodes & drivers
// ---------------------------------------------------------------------------

export const NODE_DRIVERS = ['docker', 'mock'] as const;
export type NodeDriver = (typeof NODE_DRIVERS)[number];

export const NODE_STATUSES = ['online', 'offline', 'degraded', 'unknown'] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

// ---------------------------------------------------------------------------
// Blueprints ("platters")
// ---------------------------------------------------------------------------

export const BLUEPRINT_CATEGORIES = [
  'survival',
  'sandbox',
  'shooter',
  'simulation',
  'strategy',
  'roleplay',
  'other',
] as const;
export type BlueprintCategory = (typeof BLUEPRINT_CATEGORIES)[number];

export const VARIABLE_TYPES = ['string', 'number', 'boolean', 'enum', 'password'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

export const STOP_STRATEGIES = ['command', 'signal'] as const;
export type StopStrategy = (typeof STOP_STRATEGIES)[number];

// ---------------------------------------------------------------------------
// Limits — enforced by the API, surfaced by the UI so the two never disagree
// ---------------------------------------------------------------------------

export const LIMITS = {
  /** Minimum memory we will let anyone allocate to a container. */
  minMemoryMb: 256,
  maxMemoryMb: 1_048_576,
  minDiskMb: 512,
  maxDiskMb: 10_485_760,
  /** CPU is expressed in whole cores as a float; 0 means "unlimited". */
  minCpuCores: 0,
  maxCpuCores: 256,
  minPort: 1024,
  maxPort: 65535,
  serverNameMin: 1,
  serverNameMax: 60,
  maxConsoleLineLength: 2000,
  /** Ring buffer of log lines kept in memory per server for instant console backfill. */
  consoleScrollback: 500,
  maxFileEditBytes: 5 * 1024 * 1024,
  maxUploadBytes: 2 * 1024 * 1024 * 1024,
  passwordMin: 12,
  passwordMax: 256,
} as const;

/** Default grace period before a stop escalates to SIGKILL. */
export const DEFAULT_STOP_TIMEOUT_SECONDS = 30;

/**
 * The first choice follows Mojang's published javaVersion.majorVersion for the
 * Minecraft release. Keep later runtimes available for newer mods. Older Forge
 * and its mods rely on JVM internals that changed after Java 8 and 16.
 * Snapshots and moving aliases retain the panel's existing runtime choices.
 */
export function modpackJavaVersions(version: string): readonly [string, ...string[]] {
  const release = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-(?:pre|rc)\d+)?$/.exec(version.trim());
  if (!release) return ['21', '25'];
  const major = Number(release[1]);
  const minor = Number(release[2]);
  if (major > 26 || (major === 26 && minor >= 1)) return ['25'];
  if (major === 1) {
    if (minor < 17) return ['8'];
    if (minor === 17) return ['16'];
    if (minor < 20 || (minor === 20 && Number(release[3] ?? 0) < 5)) return ['17', '21', '25'];
  }
  return ['21', '25'];
}

/** Minecraft Java switched the minimum runtime to Java 25 with the 26.1 line. */
export function requiresJava25(version: string): boolean {
  return modpackJavaVersions(version)[0] === '25';
}
