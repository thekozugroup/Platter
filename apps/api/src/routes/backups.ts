import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  backupSchema,
  backupStorageSchema,
  backupVerificationSchema,
  createBackupRequestSchema,
  idSchema,
  okSchema,
  restoreBackupRequestSchema,
} from '@platter/shared';
import {
  assertScope,
  liveActor,
  effectiveServerPermissions,
  requireServer,
} from '../plugins/auth.js';
import { forbidden, notFound } from '../lib/errors.js';
import { writeTransaction } from '../db.js';
import { serverPermissionsFor } from '../services/servers.js';
import { clientAbortSignal } from '../lib/client-abort.js';
import { attachment, sendAttachment } from './downloads.js';
import {
  checkBackupStorage,
  createBackup,
  deleteBackup,
  getBackup,
  listBackups,
  restoreBackup,
  setBackupLocked,
  toBackupWire,
  verifyBackup,
} from '../services/backups.js';

/**
 * Backups over HTTP.
 *
 * `services/backups.ts` owns its own audit trail (`backup.created` / `.restored` /
 * `.deleted`) rather than the routes recording it, unlike the power/console routes: a
 * backup's archive is built in the background, well after this handler has already
 * returned, so the service is the only thing present when the operation actually finishes.
 */

const serverIdParamSchema = z.object({ serverId: z.string().min(1).max(64) });
const backupIdParamSchema = z.object({ serverId: z.string().min(1).max(64), id: idSchema });
const listBackupsResponseSchema = z.object({ data: z.array(backupSchema) });
const lockBackupRequestSchema = z.object({ locked: z.boolean() });
const restoreResponseSchema = z.object({
  ok: z.literal(true),
  stoppedServer: z.boolean(),
  warning: z.string().optional(),
});

/** Every handler below re-checks this: `id` alone would let one server's backup id be
 * read or acted on through a different server's URL, since ids are globally unique. */
async function loadOwnedBackup(serverId: string, id: string) {
  const row = await getBackup(id);
  if (row.serverId !== serverId) throw notFound('backup');
  return row;
}

const backupRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/',
    {
      preHandler: app.requireServerAccess('backups.read'),
      schema: {
        tags: ['backups'],
        summary: "List this server's backups",
        params: serverIdParamSchema,
        response: { 200: listBackupsResponseSchema },
      },
    },
    async (request) => ({ data: (await listBackups(request.params.serverId)).map(toBackupWire) }),
  );

  app.get(
    '/storage',
    {
      config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
      preHandler: app.requireServerAccess('backups.read'),
      schema: {
        tags: ['backups'],
        summary:
          'Compare archive names and sizes with backup records without reading file contents',
        params: serverIdParamSchema,
        response: { 200: backupStorageSchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return checkBackupStorage(requireServer(request).id, clientAbortSignal(reply));
    },
  );

  app.post(
    '/',
    {
      preHandler: app.requireServerAccess('backups.create'),
      schema: {
        tags: ['backups'],
        summary: 'Start a backup (returns immediately; the archive builds in the background)',
        params: serverIdParamSchema,
        body: createBackupRequestSchema,
        response: { 202: backupSchema },
      },
    },
    async (request, reply) => {
      const server = requireServer(request);
      const row = await createBackup(server.id, {
        name: request.body.name ?? null,
        ignore: request.body.ignore,
        locked: request.body.locked,
        automatic: false,
        actorId: request.auth?.user.id ?? null,
      });
      reply.code(202);
      return toBackupWire(row);
    },
  );

  app.get(
    '/:id',
    {
      preHandler: app.requireServerAccess('backups.read'),
      schema: {
        tags: ['backups'],
        summary: 'Get one backup',
        params: backupIdParamSchema,
        response: { 200: backupSchema },
      },
    },
    async (request) =>
      toBackupWire(await loadOwnedBackup(request.params.serverId, request.params.id)),
  );

  app.post(
    '/:id/verify',
    {
      config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
      preHandler: app.requireServerAccess('backups.read'),
      schema: {
        tags: ['backups'],
        summary: 'Verify backup integrity and expanded size without stopping the game',
        params: backupIdParamSchema,
        body: z.strictObject({}).optional(),
        response: { 200: backupVerificationSchema },
      },
    },
    async (request, reply) =>
      verifyBackup(request.params.serverId, request.params.id, clientAbortSignal(reply)),
  );

  app.get(
    '/:id/download',
    {
      preHandler: app.requireServerAccess('backups.read'),
      schema: {
        tags: ['backups'],
        summary: 'Download a backup archive',
        params: backupIdParamSchema,
      },
    },
    async (request, reply) => {
      const signal = clientAbortSignal(reply);
      const file = await attachment({ kind: 'backup', ...request.params }, signal);
      try {
        // A full archive read may outlast the caller's access. Recheck
        // in a short snapshot after disk I/O, including scoped GET keys.
        await writeTransaction(async (tx) => {
          if (!request.auth) throw forbidden();
          const actor = await liveActor(tx, request.auth);
          assertScope(actor, 'backups.read');
          const server = await tx.server.findUnique({
            where: { id: request.params.serverId },
            select: { id: true, ownerId: true },
          });
          if (
            !server ||
            !(await serverPermissionsFor(server, actor.user, request.log, tx))?.has('backups.read')
          )
            throw forbidden();
        });
        signal.throwIfAborted();
        return sendAttachment(reply, file);
      } catch (error) {
        file.stream.destroy();
        throw error;
      }
    },
  );

  app.patch(
    '/:id',
    {
      // Gated behind the same permission as deletion: locking/unlocking only ever changes
      // whether this backup *can* be deleted, so it belongs to the same grant.
      preHandler: app.requireServerAccess('backups.delete'),
      schema: {
        tags: ['backups'],
        summary: 'Lock or unlock a backup (locked backups cannot be deleted or rotated)',
        params: backupIdParamSchema,
        body: lockBackupRequestSchema,
        response: { 200: backupSchema },
      },
    },
    async (request) => {
      await loadOwnedBackup(request.params.serverId, request.params.id);
      // A collaborator may have deletion/locking access without read access.
      const permissions =
        request.auth &&
        (await effectiveServerPermissions(request.auth, requireServer(request), request.log));
      const backup = toBackupWire(await setBackupLocked(request.params.id, request.body.locked));
      if (!permissions?.has('backups.read')) {
        backup.configuredModpack = null;
        backup.lastRestoredAt = null;
      }
      return backup;
    },
  );

  app.delete(
    '/:id',
    {
      preHandler: app.requireServerAccess('backups.delete'),
      schema: {
        tags: ['backups'],
        summary: 'Delete a backup',
        params: backupIdParamSchema,
        response: { 200: okSchema },
      },
    },
    async (request) => {
      await loadOwnedBackup(request.params.serverId, request.params.id);
      await deleteBackup(request.params.id, request.auth?.user.id ?? null);
      return { ok: true as const };
    },
  );

  app.post(
    '/:id/restore',
    {
      preHandler: app.requireServerAccess('backups.restore'),
      schema: {
        tags: ['backups'],
        summary: 'Restore a backup onto its server (stops the server first if it is running)',
        params: backupIdParamSchema,
        body: restoreBackupRequestSchema,
        response: { 200: restoreResponseSchema },
      },
    },
    async (request) => {
      await loadOwnedBackup(request.params.serverId, request.params.id);
      const result = await restoreBackup(request.params.id, {
        truncate: request.body.truncate,
        actorId: request.auth?.user.id ?? null,
      });
      return { ok: true as const, ...result };
    },
  );
};

export default backupRoutes;
