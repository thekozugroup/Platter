import { CronExpressionParser } from 'cron-parser';
import type { Schedule as ScheduleRow } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import {
  SCHEDULE_RUN_REASONS,
  isUnknownRun,
  PlatterError,
  SCHEDULE_ACTIONS,
  type ScheduleAction,
} from '@platter/shared';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { redactCommand } from '../lib/redact.js';
import { retry, withTimeout } from '../lib/async.js';
import { newId } from '../lib/ids.js';
import { BACKUP_RUN_PREFIX, backupInProgress, createScheduledBackup } from './backups.js';
import { recordAudit } from './audit.js';
import { schedulerRuns } from './metrics.js';
import { restartServer, sendCommand, startServer, stopServer } from './lifecycle.js';

/**
 * The cron dispatcher.
 *
 * One timer for the whole process, always re-armed for whichever enabled schedule is due
 * soonest — not one `setTimeout` per schedule, which would be as many live timers as rows
 * in the table. The wake is capped at `HEARTBEAT_MS` even when nothing is due sooner, so a
 * schedule created or edited while the loop is asleep is still noticed within half a
 * minute without routes having to reach into this module to say so.
 */

const HEARTBEAT_MS = 30_000;
/** Comfortably under `setTimeout`'s ~24.8 day (2^31 ms) ceiling. */
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
/** One tick cannot be made to run an unbounded backlog just because Platter was down. */
const MAX_DUE_PER_TICK = 50;

let logger: FastifyBaseLogger | null = null;
let started = false;
let heartbeatMs = HEARTBEAT_MS;
let timer: NodeJS.Timeout | null = null;

/** Schedule ids currently executing in this process — the overlap guard. A manual "run
 * now" and the automatic tick both check and hold this before running anything. */
const running = new Map<string, Promise<void>>();
const busyServers = new Set<string>();
let stopping = false;

function report(level: 'warn' | 'error', context: Record<string, unknown>, message: string): void {
  if (logger) {
    logger[level](context, message);
    return;
  }
  // Before `startScheduler` is given a logger, or in a test with none, there is still
  // somewhere to say it.
  const detail = JSON.stringify(context, (_key, value: unknown) =>
    value instanceof Error ? value.message : value,
  );
  process.stderr.write(`${message}: ${detail}\n`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

// ---------------------------------------------------------------------------
// The pure part — no database, fully unit-testable
// ---------------------------------------------------------------------------

function assertValidTimezone(timezone: string): void {
  try {
    // Constructed only to let it validate the zone name; a bad one throws a RangeError.
    Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw badRequest(`"${timezone}" is not a recognised timezone.`);
  }
}

/**
 * The next fire time strictly after `from`, in `timezone`.
 *
 * `cron-parser` handles DST itself (it walks real wall-clock time in the given zone, not
 * UTC-plus-an-offset), so a schedule set for `0 2 * * *` in a zone that skips 02:00 on a
 * spring-forward day lands on the next time that hour actually occurs, and a fall-back
 * day's repeated hour fires once, not twice — this function just has to trust that rather
 * than reimplement it.
 */
export function computeNextRun(cron: string, timezone: string, from: Date = new Date()): Date {
  assertValidTimezone(timezone);
  try {
    const interval = CronExpressionParser.parse(cron, { currentDate: from, tz: timezone });
    return interval.next().toDate();
  } catch (error) {
    throw badRequest(`That schedule could not be understood: ${messageOf(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Persistence glue
// ---------------------------------------------------------------------------

/** Advance only the occurrence we read. An edit may have replaced its
 * action, command or online requirement without changing the fire time. */
async function advance(row: ScheduleRow) {
  const nextRunAt = row.enabled ? computeNextRun(row.cron, row.timezone) : null;
  const claimed = await prisma.schedule.updateMany({
    where: { ...scheduleDefinition(row), nextRunAt: row.nextRunAt },
    data: { nextRunAt },
  });
  return claimed.count === 1 ? nextRunAt : null;
}

export async function recomputeNextRun(id: string): Promise<Date | null> {
  const row = await prisma.schedule.findUnique({ where: { id } });
  if (!row) throw notFound('schedule');
  return advance(row);
}

/** Only act on the schedule definition that was authorized or selected.
 * Execution history and the independent automatic cursor are not edits. */
export function scheduleDefinition({
  id,
  serverId,
  action,
  payload,
  name,
  enabled,
  cron,
  timezone,
  onlyWhenOnline,
}: ScheduleRow) {
  return { id, serverId, action, payload, name, enabled, cron, timezone, onlyWhenOnline };
}

function isScheduleAction(value: string): value is ScheduleAction {
  return (SCHEDULE_ACTIONS as readonly string[]).includes(value);
}

interface ExecuteOutcome {
  status: 'success' | 'failed' | 'skipped';
  error: string | null;
  backupId?: string;
}

async function executeAction(
  row: ScheduleRow,
  actorId: string | null,
  marker: string,
): Promise<ExecuteOutcome> {
  if (!isScheduleAction(row.action)) {
    return { status: 'failed', error: `Unknown schedule action "${row.action}".` };
  }

  const server = await prisma.server.findUnique({
    where: { id: row.serverId },
    select: { status: true, suspended: true },
  });
  if (!server) return { status: 'failed', error: 'The server no longer exists.' };
  if (stopping) return { status: 'skipped', error: SCHEDULE_RUN_REASONS.stopping };

  // `onlyWhenOnline` skips rather than waking a stopped server: the alternative — quietly
  // starting it just to run an unrelated action — is a surprise no schedule should spring
  // on an operator. `start` is exempt, since refusing to run *because the server is off*
  // would defeat the one action whose entire purpose is turning it on.
  const isOnline = !server.suspended && server.status === 'running';
  if (row.action !== 'start' && row.onlyWhenOnline && !isOnline) {
    return { status: 'skipped', error: SCHEDULE_RUN_REASONS.offline };
  }

  try {
    switch (row.action) {
      case 'start':
        await startServer(row.serverId, actorId);
        break;
      case 'stop':
        await stopServer(row.serverId, actorId);
        break;
      case 'restart':
        await restartServer(row.serverId, actorId);
        break;
      case 'command':
        if (!row.payload)
          return { status: 'failed', error: 'This schedule has no command configured.' };
        await sendCommand(row.serverId, row.payload, actorId);
        break;
      case 'backup': {
        const { backupId, error } = await createScheduledBackup(
          row.serverId,
          actorId,
          row.onlyWhenOnline,
          { id: row.id, marker },
        );
        return { backupId, status: error === null ? 'success' : 'failed', error };
      }
    }
    return { status: 'success', error: null };
  } catch (error) {
    // A state mismatch (already running, already stopped, an install in progress) is the
    // ordinary outcome of a cron-driven action landing on a server a human already acted
    // on — not a failure worth alarming anyone about.
    if (error instanceof PlatterError && error.code === 'invalid_state') {
      return { status: 'skipped', error: error.message };
    }
    return { status: 'failed', error: messageOf(error) };
  }
}

async function runOnce(
  row: ScheduleRow,
  actorId: string | null,
  marker: string,
  skip?: string,
): Promise<void> {
  // Resolved before the write so the entry still names whoever pressed "run now" after the
  // account is deleted — `recordAudit` cannot look it up later, and an entry that says
  // only `actorId=usr_…` is the least useful row in the log for the one action that is
  // hardest to attribute.
  const actorName = actorId === null ? null : await actorDisplayName(actorId);
  const outcome: ExecuteOutcome = skip
    ? { status: 'skipped', error: skip }
    : await executeAction(row, actorId, marker).catch((error: unknown) => {
        report('error', { err: error, scheduleId: row.id }, 'could not check the scheduled server');
        return { status: 'failed' as const, error: 'Could not check the server before this run.' };
      });
  schedulerRuns.inc({ action: row.action, outcome: outcome.status });
  // Only retry the idempotent result write. An ambiguous commit, edit or
  // later run retires this marker, so an old retry cannot win over it.
  const finished = new Date();
  await retry(
    () =>
      prisma.schedule.updateMany({
        where: {
          id: row.id,
          serverId: row.serverId,
          action: row.action,
          payload: row.payload,
          lastRunStatus: outcome.backupId ? BACKUP_RUN_PREFIX + outcome.backupId : marker,
        },
        data: { lastRunAt: finished, lastRunStatus: outcome.status, lastRunError: outcome.error },
      }),
    { attempts: 3, baseMs: 50, maxMs: 100 },
  ).catch((error: unknown) => {
    report('error', { err: error, scheduleId: row.id }, 'could not record a schedule run');
  });

  await recordAudit({
    action: 'schedule.executed',
    targetType: 'schedule',
    actorId,
    actorName,
    targetId: row.id,
    targetName: row.name,
    metadata: {
      action: row.action,
      status: outcome.status,
      ...(outcome.backupId ? { backupId: outcome.backupId } : {}),
      serverId: row.serverId,
      // What was actually run. Direct console input has always been recorded; the
      // scheduled path recorded only the action name, which made it the least audited way
      // to run a command and the most attractive one to abuse.
      ...(row.action === 'command' && row.payload !== null
        ? { payload: redactCommand(row.payload) }
        : {}),
    },
    logger: logger ?? undefined,
  });
}

/** The actor's name at the moment they acted, for the audit entry above. */
async function actorDisplayName(actorId: string): Promise<string | null> {
  const user = await prisma.user
    .findUnique({ where: { id: actorId }, select: { displayName: true } })
    .catch(() => null);
  return user?.displayName ?? null;
}

/** Triggered by a human, right now — used by the `/schedules/:id/run` route. Does not
 * touch `nextRunAt`: a one-off run must not disturb the schedule's own timing. */
export async function runScheduleNow(
  selection: string | ScheduleRow,
  actorId: string | null = null,
  confirmUnknownAt?: string | null,
): Promise<void> {
  const where = typeof selection === 'string' ? { id: selection } : scheduleDefinition(selection);
  const row = await prisma.schedule.findUnique({ where });
  if (!row) {
    if (typeof selection !== 'string')
      throw conflict('The schedule changed. Refresh it before running it.');
    throw notFound('schedule');
  }
  // The definition token intentionally does not track executions. A user
  // must also acknowledge this particular run, never a newer outcome.
  const status =
    isActiveRun(row.lastRunStatus) && !running.has(row.id)
      ? (await resolveDetached([row], SCHEDULE_RUN_REASONS.unconfirmed))[0]!
      : row;
  // Check after the optional lookup. A new worker may have started.
  if (stopping) throw conflict(SCHEDULE_RUN_REASONS.stopping);
  if (running.has(row.id)) throw conflict('This schedule is already running.');
  const required = isUnknownRun(status) ? (row.lastRunAt?.toISOString() ?? null) : undefined;
  if (required !== confirmUnknownAt) {
    throw conflict(
      required === undefined
        ? 'The run result changed. Refresh the schedule before running it again.'
        : 'The last run may have taken effect. Check the server, then GET the schedule and send its revision in X-Platter-Schedule-Revision and lastRunAt as confirmUnknownAt to repeat it.',
    );
  }
  await dispatch(row, actorId, true);
}

// A queued second restart or a restart during a queued snapshot can act
// on a different game instance. Keep independent console timers available.
function dispatch(row: ScheduleRow, actorId: string | null, manual: boolean) {
  const exclusive = row.action !== 'command';
  const busy = exclusive && (busyServers.has(row.serverId) || backupInProgress(row.serverId));
  const message = SCHEDULE_RUN_REASONS.busy;
  if (busy && manual) throw conflict(message);
  const claimed = exclusive && !busy;
  if (claimed) busyServers.add(row.serverId);
  // Publish the run before acknowledging a manual request or executing a
  // side effect. The private marker guards late completions and restarts.
  const marker = RUN_PREFIX + newId('sch');
  const accepted = prisma.schedule
    .updateMany({
      where: {
        ...scheduleDefinition(row),
        lastRunAt: row.lastRunAt,
        lastRunStatus: row.lastRunStatus,
        lastRunError: row.lastRunError,
      },
      data: { lastRunAt: new Date(), lastRunStatus: marker, lastRunError: null },
    })
    .then(({ count }) => {
      if (count !== 1) throw conflict('The schedule changed. Refresh it before running it.');
    });
  const task = accepted
    .then(
      () =>
        runOnce(row, actorId, marker, busy ? message : undefined).catch((error: unknown) =>
          report('error', { err: error, scheduleId: row.id }, 'a schedule run failed'),
        ),
      // The caller handles the rejected claim and no action is dispatched.
      () => undefined,
    )
    .finally(() => {
      running.delete(row.id);
      if (claimed) busyServers.delete(row.serverId);
    });
  running.set(row.id, task);
  return accepted;
}

async function advanceEnabled(row: ScheduleRow) {
  try {
    return await advance(row);
  } catch (error) {
    if (!(error instanceof PlatterError && error.code === 'bad_request')) throw error;
    // Bad cron or a retired timezone. Never disable a concurrent repair.
    await prisma.schedule.updateMany({
      where: { ...scheduleDefinition(row), nextRunAt: row.nextRunAt },
      data: {
        enabled: false,
        nextRunAt: null,
        lastRunAt: new Date(),
        lastRunStatus: 'failed',
        lastRunError: messageOf(error),
      },
    });
    return null;
  }
}

async function claimAndRun(row: ScheduleRow): Promise<void> {
  if (!started) return;
  const nextRunAt = await advanceEnabled(row);
  if (!nextRunAt || !started) return;

  // The overlap check happens *after* the claim, not before it.
  //
  // A run that outlives its own next occurrence — a 90-minute backup on an hourly schedule
  // — used to return here with `nextRunAt` still in the past, so `armTimer` computed a zero
  // delay and `tick` re-entered immediately: a busy loop hammering SQLite for the rest of
  // the run. Advancing first means the occurrence is skipped, which is what "one schedule
  // never runs twice concurrently" has always meant, and the loop goes back to sleep.
  if (running.has(row.id)) {
    report(
      'warn',
      { scheduleId: row.id },
      'skipping an occurrence: the previous run is still going',
    );
    return;
  }

  await dispatch(row, null, false);
}

async function runDueSchedules(): Promise<void> {
  const due = await prisma.schedule.findMany({
    where: { enabled: true, nextRunAt: { lte: new Date() } },
    orderBy: { nextRunAt: 'asc' },
    take: MAX_DUE_PER_TICK,
  });
  // The claims are awaited, the runs are not. `tick` re-arms the timer as soon as this
  // returns and plans the next wake by re-reading `nextRunAt`; returning before the claims
  // commit reads the very rows this pass is about to advance, computes a zero delay, and
  // ticks straight back into the same query.
  await Promise.allSettled(
    due.map(async (row) =>
      claimAndRun(row).catch((error: unknown) => {
        report('error', { err: error, scheduleId: row.id }, 'a scheduled run failed to start');
      }),
    ),
  );
}

async function armTimer(): Promise<void> {
  if (!started) return;
  let delay = heartbeatMs;
  try {
    const next = await prisma.schedule.findFirst({
      where: { enabled: true, nextRunAt: { not: null } },
      orderBy: { nextRunAt: 'asc' },
      select: { nextRunAt: true },
    });
    if (next?.nextRunAt) {
      delay = Math.min(heartbeatMs, Math.max(0, next.nextRunAt.getTime() - Date.now()));
    }
  } catch (error) {
    report('warn', { err: error }, 'could not plan the next scheduler wake; using the heartbeat');
  }

  if (!started) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tick(), Math.min(delay, MAX_TIMER_MS));
  // A sleeping scheduler must not be the reason the process cannot exit.
  timer.unref();
}

async function tick(): Promise<void> {
  timer = null;
  if (!started) return;
  try {
    await runDueSchedules();
  } catch (error) {
    // Whatever just went wrong, the loop itself must survive it — a throwing task, or a
    // failed query, is a bad run, not a dead scheduler.
    report('error', { err: error }, 'a scheduler tick failed');
  }
  await armTimer();
}

const RUN_PREFIX = 'running:';

export function isActiveRun(value: string | null): boolean {
  return !!value && (value.startsWith(RUN_PREFIX) || value.startsWith(BACKUP_RUN_PREFIX));
}

// Resolve only exact, automatic archives on the same server. A completed
// row without a valid checksum is insufficient evidence. No disk reads,
// commands or archive writes are triggered by this lookup.
type RunMarker = Pick<ScheduleRow, 'serverId' | 'action' | 'lastRunStatus'>;
async function resolveDetached<T extends RunMarker>(rows: T[], reason: string) {
  const ids = rows.flatMap((row) =>
    row.action === 'backup' && row.lastRunStatus?.startsWith(BACKUP_RUN_PREFIX)
      ? [row.lastRunStatus.slice(BACKUP_RUN_PREFIX.length)]
      : [],
  );
  const records = ids.length
    ? await prisma.backup.findMany({
        where: { id: { in: ids }, automatic: true },
        select: { id: true, serverId: true, status: true, checksum: true },
      })
    : [];
  const archives = new Map(records.map((record) => [BACKUP_RUN_PREFIX + record.id, record]));
  return rows.map((row) => {
    const backup =
      row.action === 'backup' && row.lastRunStatus ? archives.get(row.lastRunStatus) : undefined;
    if (backup?.serverId === row.serverId) {
      if (backup.status === 'completed' && /^[0-9a-f]{64}$/i.test(backup.checksum ?? ''))
        return { ...row, lastRunStatus: 'success', lastRunError: null };
      if (backup.status === 'failed')
        return {
          ...row,
          lastRunStatus: 'failed',
          lastRunError: SCHEDULE_RUN_REASONS.backupFailed,
        };
    }
    return { ...row, lastRunStatus: 'unknown', lastRunError: reason };
  });
}

// Only markers without a local worker need a second read. The task may have
// finished after SELECT but before its result reached the route. Never write
// here. Boot recovery still needs the durable marker to check a backup.
export async function visibleRuns(rows: ScheduleRow[]): Promise<ScheduleRow[]> {
  const detached = rows.filter((row) => isActiveRun(row.lastRunStatus) && !running.has(row.id));
  if (!detached.length) return rows;
  const fresh = new Map<string, ScheduleRow>();
  for (let i = 0; i < detached.length; i += MAX_DUE_PER_TICK) {
    const batch = detached.slice(i, i + MAX_DUE_PER_TICK);
    const old = new Map(batch.map((row) => [row.id, row]));
    const current = await prisma.schedule.findMany({ where: { id: { in: [...old.keys()] } } });
    const stillDetached = current.filter((row) => {
      const before = old.get(row.id);
      if (
        !before ||
        row.serverId !== before.serverId ||
        row.action !== before.action ||
        row.payload !== before.payload
      )
        return false;
      if (row.lastRunStatus === before.lastRunStatus && !running.has(row.id)) return true;
      fresh.set(row.id, row);
      return false;
    });
    for (const row of await resolveDetached(stillDetached, SCHEDULE_RUN_REASONS.unconfirmed))
      fresh.set(row.id, row);
  }
  return rows.map((row) => fresh.get(row.id) ?? row);
}

// Boot runs after backup recovery. A completed worker may have committed
// before the dispatcher saved its terminal outcome. No action is replayed.
async function recoverInterruptedRuns() {
  let after = '';
  while (started) {
    const rows = await prisma.schedule.findMany({
      where: {
        id: { gt: after },
        OR: [
          { lastRunStatus: { startsWith: RUN_PREFIX } },
          { lastRunStatus: { startsWith: BACKUP_RUN_PREFIX } },
        ],
      },
      orderBy: { id: 'asc' },
      take: MAX_DUE_PER_TICK,
      select: { id: true, serverId: true, action: true, lastRunStatus: true },
    });
    const results = await resolveDetached(rows, SCHEDULE_RUN_REASONS.interrupted);
    for (const [index, row] of rows.entries()) {
      if (!started) return;
      after = row.id;
      const marker = row.lastRunStatus;
      if (running.has(row.id) || !marker || !isActiveRun(marker)) continue;
      const { lastRunStatus, lastRunError } = results[index]!;
      await prisma.schedule.updateMany({
        where: { id: row.id, serverId: row.serverId, action: row.action, lastRunStatus: marker },
        data: { lastRunStatus, lastRunError },
      });
    }
    if (rows.length < MAX_DUE_PER_TICK) return;
  }
}

export interface StartSchedulerOptions {
  /** Overrides the heartbeat (default 30s) — tests use a short one so they don't wait. */
  intervalMs?: number;
  logger?: FastifyBaseLogger;
}

export async function startScheduler(options: StartSchedulerOptions = {}): Promise<void> {
  if (started) return;
  started = true;
  stopping = false;
  logger = options.logger ?? null;
  heartbeatMs = Math.max(1, options.intervalMs ?? HEARTBEAT_MS);

  await recoverInterruptedRuns();

  // Missed runs while Platter was down are skipped, not stampeded: an overdue schedule is
  // fast-forwarded to its next future occurrence here, once, instead of being fired the
  // moment the loop starts — a daily schedule after a week of downtime gets one run
  // scheduled for tomorrow, not seven queued back to back today.
  const cutoff = new Date();
  let after = '';
  while (started) {
    const overdue = await prisma.schedule.findMany({
      where: {
        enabled: true,
        id: { gt: after },
        OR: [{ nextRunAt: null }, { nextRunAt: { lte: cutoff } }],
      },
      orderBy: { id: 'asc' },
      take: MAX_DUE_PER_TICK,
    });
    for (const row of overdue) {
      if (!started) return;
      after = row.id;
      await advanceEnabled(row).catch((error: unknown) => {
        report(
          'warn',
          { err: error, scheduleId: row.id },
          'could not fast-forward an overdue schedule',
        );
      });
    }
    if (overdue.length < MAX_DUE_PER_TICK) break;
  }

  await armTimer();
}

export function stopScheduler(): void {
  started = false;
  stopping = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

/** Backup workers drain separately. Give remaining power calls and final
 * schedule/audit writes a bounded wait before the database disconnects. */
export async function drainScheduleRuns(): Promise<void> {
  if (!running.size) return;
  try {
    await withTimeout(
      Promise.allSettled([...running.values()]),
      5_000,
      'Scheduled work is still running.',
    );
  } catch (error) {
    report(
      'warn',
      { err: error, count: running.size },
      'schedule results could not all be saved before shutdown',
    );
  }
}

/** Test-only: clears everything `stopScheduler` leaves behind (the overlap guard, the
 * logger, the heartbeat override) so one test file's runs cannot bleed into the next. */
export function resetSchedulerState(): void {
  stopScheduler();
  running.clear();
  busyServers.clear();
  stopping = false;
  logger = null;
  heartbeatMs = HEARTBEAT_MS;
}
