import { createHash } from 'node:crypto';
import type { Schedule as ScheduleRow } from '@prisma/client';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  SCHEDULE_ACTIONS,
  SCHEDULE_ACTION_PERMISSION,
  createScheduleRequestSchema,
  idSchema,
  okSchema,
  scheduleSchema,
  updateScheduleRequestSchema,
  type Schedule,
  type ScheduleAction,
} from '@platter/shared';
import { prisma } from '../db.js';
import { assertServerPermission, requireServer } from '../plugins/auth.js';
import { badRequest, conflict, isPrismaKnownError, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { recordAuditFromRequest } from '../services/audit.js';
import {
  computeNextRun,
  isActiveRun,
  runScheduleNow,
  scheduleDefinition,
  visibleRuns,
} from '../services/scheduler.js';

/**
 * Schedule CRUD lives here; the dispatcher that actually fires them lives in
 * `services/scheduler.ts`. `nextRunAt` is computed with that module's pure
 * `computeNextRun` on every write below, so the running loop never has to special-case a
 * schedule it has not seen a database write for yet.
 */

const serverIdParamSchema = z.object({ serverId: z.string().min(1).max(64) });
const scheduleIdParamSchema = z.object({ serverId: z.string().min(1).max(64), id: idSchema });
// Optional for older API clients. The panel sends the revision it actually
// displayed, including for destructive and immediate actions.
const revisionHeader = 'x-platter-schedule-revision';
const mutationHeaders = z
  .object({
    [revisionHeader]: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .passthrough();

const listSchedulesResponseSchema = z.object({
  data: z.array(scheduleSchema),
  serverTime: z.string().datetime(),
});

function toScheduleAction(value: string): ScheduleAction {
  return (SCHEDULE_ACTIONS as readonly string[]).includes(value)
    ? (value as ScheduleAction)
    : 'command';
}

function toLastRunStatus(value: string | null): Schedule['lastRunStatus'] {
  if (isActiveRun(value)) return 'running';
  return value === 'success' || value === 'failed' || value === 'skipped' ? value : null;
}

function revisionOf(row: ScheduleRow) {
  return createHash('sha256')
    .update(JSON.stringify(scheduleDefinition(row)))
    .digest('hex');
}

function toScheduleWire(row: ScheduleRow): Schedule {
  return {
    revision: revisionOf(row),
    id: row.id,
    serverId: row.serverId,
    name: row.name,
    cron: row.cron,
    timezone: row.timezone,
    action: toScheduleAction(row.action),
    payload: row.payload,
    enabled: row.enabled,
    onlyWhenOnline: row.onlyWhenOnline,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastRunStatus: toLastRunStatus(row.lastRunStatus),
    lastRunError: row.lastRunError,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function singleSchedule(row: ScheduleRow): Promise<Schedule> {
  const [current] = await visibleRuns([row]);
  return toScheduleWire(current ?? row);
}

/** Every handler re-checks this: a schedule id alone would let one server's schedule be
 * read or acted on through a different server's URL, since ids are globally unique. */
async function loadOwnedSchedule(
  serverId: string,
  id: string,
  revision?: string,
): Promise<ScheduleRow> {
  const row = await prisma.schedule.findUnique({ where: { id } });
  if (!row || row.serverId !== serverId) throw notFound('schedule');
  if (revision !== undefined && revision !== revisionOf(row))
    throw conflict('This schedule changed. Refresh it before trying again.');
  return row;
}

/**
 * A schedule costs what its action costs.
 *
 * `schedules.write` on its own was a universal escalation: the dispatcher in
 * `services/scheduler.ts` calls `stopServer`, `sendCommand` and `createBackup` with no
 * principal and therefore no permission check, and `POST /:id/run` fires it synchronously,
 * so there was not even a cron wait between "may edit schedules" and "may type `op me` into
 * the console". Checked here, where the acting principal is still on the request, at every
 * point a schedule's action is chosen or replayed.
 */
async function assertMayScheduleAction(
  request: Parameters<typeof assertServerPermission>[0],
  action: ScheduleAction,
): Promise<void> {
  await assertServerPermission(request, SCHEDULE_ACTION_PERMISSION[action]);
}

const scheduleRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/',
    {
      preHandler: app.requireServerAccess('schedules.read'),
      schema: {
        tags: ['schedules'],
        summary: "List this server's schedules",
        params: serverIdParamSchema,
        response: { 200: listSchedulesResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const rows = await prisma.schedule.findMany({
        where: { serverId: request.params.serverId },
        orderBy: { createdAt: 'desc' },
      });
      // A workstation clock can be hours off. Use one response to anchor
      // the panel's next refresh to the clock that drives the scheduler.
      return {
        data: (await visibleRuns(rows)).map(toScheduleWire),
        serverTime: new Date().toISOString(),
      };
    },
  );

  app.post(
    '/',
    {
      preHandler: app.requireServerAccess('schedules.write'),
      schema: {
        tags: ['schedules'],
        summary: 'Create a schedule',
        params: serverIdParamSchema,
        body: createScheduleRequestSchema,
        response: { 201: scheduleSchema },
      },
    },
    async (request, reply) => {
      const server = requireServer(request);
      const body = request.body;
      await assertMayScheduleAction(request, body.action);
      // Validated here (cron-parser plus a real timezone check), not just by the shared
      // schema's loose "looks like a cron expression" regex — a schedule that fails this
      // must never reach the database with a `nextRunAt` nobody could compute.
      const nextRunAt = body.enabled ? computeNextRun(body.cron, body.timezone, new Date()) : null;

      const row = await prisma.schedule.create({
        data: {
          id: newId('sch'),
          serverId: server.id,
          name: body.name,
          cron: body.cron,
          timezone: body.timezone,
          action: body.action,
          payload: body.payload,
          enabled: body.enabled,
          onlyWhenOnline: body.onlyWhenOnline,
          nextRunAt,
        },
      });

      await recordAuditFromRequest(request, {
        action: 'schedule.created',
        targetType: 'schedule',
        targetId: row.id,
        targetName: row.name,
        metadata: { serverId: server.id, action: row.action, cron: row.cron },
      });

      reply.code(201);
      return singleSchedule(row);
    },
  );

  app.get(
    '/:id',
    {
      preHandler: app.requireServerAccess('schedules.read'),
      schema: {
        tags: ['schedules'],
        summary: 'Get one schedule',
        params: scheduleIdParamSchema,
        response: { 200: scheduleSchema },
      },
    },
    async (request) =>
      singleSchedule(await loadOwnedSchedule(request.params.serverId, request.params.id)),
  );

  app.patch(
    '/:id',
    {
      preHandler: app.requireServerAccess('schedules.write'),
      schema: {
        tags: ['schedules'],
        summary: 'Update a schedule',
        headers: mutationHeaders,
        params: scheduleIdParamSchema,
        body: updateScheduleRequestSchema,
        response: { 200: scheduleSchema },
      },
    },
    async (request) => {
      const existing = await loadOwnedSchedule(
        request.params.serverId,
        request.params.id,
        request.headers[revisionHeader],
      );
      const patch = request.body;

      const merged = {
        name: patch.name ?? existing.name,
        cron: patch.cron ?? existing.cron,
        timezone: patch.timezone ?? existing.timezone,
        action: patch.action ?? toScheduleAction(existing.action),
        payload: patch.payload !== undefined ? patch.payload : existing.payload,
        enabled: patch.enabled ?? existing.enabled,
        onlyWhenOnline: patch.onlyWhenOnline ?? existing.onlyWhenOnline,
      };

      // `createScheduleRequestSchema` enforces "a `command` schedule needs a command" at
      // creation; `updateScheduleRequestSchema` cannot re-check it because it only sees
      // the fields actually sent, not the row they are merging into. Re-checked here
      // against the merged result so a PATCH that flips the action to `command` without
      // also sending a payload cannot slip past it.
      if (merged.action === 'command' && !merged.payload?.trim()) {
        throw badRequest('Enter the command to run.', { payload: ['Enter the command to run.'] });
      }

      // The resulting action, which is the one this schedule will fire. Not also the action
      // it is replacing: `DELETE` needs only `schedules.write`, so demanding permission for
      // the outgoing action would add friction without closing anything.
      await assertMayScheduleAction(request, merged.action);

      const nextRunAt = merged.enabled
        ? computeNextRun(merged.cron, merged.timezone, new Date())
        : null;

      const row = await prisma.schedule
        .update({
          where: scheduleDefinition(existing),
          data: {
            ...merged,
            nextRunAt,
            // A result for a replaced action must never label the new one.
            ...(merged.action !== existing.action || merged.payload !== existing.payload
              ? { lastRunAt: null, lastRunStatus: null, lastRunError: null }
              : {}),
          },
        })
        .catch((error: unknown) => {
          if (isPrismaKnownError(error) && error.code === 'P2025')
            throw conflict('The schedule changed. Refresh it before saving.');
          throw error;
        });

      await recordAuditFromRequest(request, {
        action: 'schedule.updated',
        targetType: 'schedule',
        targetId: row.id,
        targetName: row.name,
        metadata: { serverId: row.serverId },
      });

      return singleSchedule(row);
    },
  );

  app.delete(
    '/:id',
    {
      preHandler: app.requireServerAccess('schedules.write'),
      schema: {
        tags: ['schedules'],
        summary: 'Delete a schedule',
        headers: mutationHeaders,
        params: scheduleIdParamSchema,
        response: { 200: okSchema },
      },
    },
    async (request) => {
      const existing = await loadOwnedSchedule(
        request.params.serverId,
        request.params.id,
        request.headers[revisionHeader],
      );
      const removed = await prisma.schedule.deleteMany({ where: scheduleDefinition(existing) });
      if (removed.count !== 1)
        throw conflict('This schedule changed. Refresh it before trying again.');
      await recordAuditFromRequest(request, {
        action: 'schedule.deleted',
        targetType: 'schedule',
        targetId: existing.id,
        targetName: existing.name,
        metadata: { serverId: existing.serverId },
      });
      return { ok: true as const };
    },
  );

  app.post(
    '/:id/run',
    {
      preHandler: app.requireServerAccess('schedules.write'),
      schema: {
        tags: ['schedules'],
        summary: 'Run a schedule now, independent of its cron (does not move its next run)',
        headers: mutationHeaders,
        params: scheduleIdParamSchema,
        response: { 202: okSchema },
      },
    },
    async (request, reply) => {
      const existing = await loadOwnedSchedule(
        request.params.serverId,
        request.params.id,
        request.headers[revisionHeader],
      );
      // The synchronous escalation primitive, if this is missing: no cron wait between
      // storing an action and having it performed.
      await assertMayScheduleAction(request, toScheduleAction(existing.action));
      await runScheduleNow(existing, request.auth?.user.id ?? null);
      reply.code(202);
      return { ok: true as const };
    },
  );
};

export default scheduleRoutes;
