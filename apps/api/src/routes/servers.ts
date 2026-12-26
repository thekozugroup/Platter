import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  roleAtLeast,
  consoleCommandRequestSchema,
  createServerRequestSchema,
  listServersQuerySchema,
  paginatedSchema,
  powerRequestSchema,
  serverSchema,
  serverDiagnosticsSchema,
  worldVersionSchema,
  serverStatsSchema,
  serverSubuserSchema,
  serverModpackSchema,
  serverSummarySchema,
  updateServerRequestSchema,
  updateSubuserRequestSchema,
  upsertSubuserRequestSchema,
  POWER_ACTION_PERMISSION,
  SERVER_PERMISSIONS,
  type ServerPermission,
} from '@platter/shared';
import { forbidden, unauthenticated } from '../lib/errors.js';
import { redactCommand } from '../lib/redact.js';
import {
  assertRequestScope,
  assertServerPermission,
  assertScope,
  effectiveServerPermissions,
  requireServer,
  type AuthenticatedUser,
  type ServerRecord,
} from '../plugins/auth.js';
import { proxiedIconUrl } from '../mods/icon-proxy.js';
import { inspectWorldVersion } from '../services/world-version.js';
import { getServerDiagnostics } from '../services/diagnostics.js';
import { recordAuditFromRequest } from '../services/audit.js';
import { clientAbortSignal } from '../lib/client-abort.js';
import { resolveNewPack } from '../services/modpack-versions.js';
import { resolveModpack } from '../services/modpacks.js';
import {
  deleteServer,
  performPowerAction,
  reinstallServer,
  sendCommand,
} from '../services/lifecycle.js';
import {
  addSubuser,
  assertSendableCommand,
  createServer,
  getServerStats,
  listServers,
  listSubusers,
  loadServerDto,
  modpackFor,
  removeSubuser,
  serverPermissionsFor,
  updateServer,
  updateSubuser,
} from '../services/servers.js';

/**
 * The core server surface: the list, one server, its power state and its collaborators.
 *
 * Two rules keep this file thin. Authorisation is always a `requireServerAccess`
 * preHandler, never an `if` in a handler — so a route that forgets one fails closed at
 * `requireServer` instead of serving unauthorised data. And no handler touches Prisma or a
 * driver directly: `services/servers.ts` owns the row-to-wire mapping and
 * `services/lifecycle.ts` owns every status transition, because a status written from here
 * would never reach the console socket.
 */

/**
 * Deliberately looser than an id's real shape (mirrors `fileRoutes`): this exists only so
 * `request.params.serverId` is typed. A malformed id has to reach `requireServerAccess`
 * and come back as the same 404 a well-formed but missing one does, rather than a 422 that
 * tells a prober the difference.
 */
const serverIdParamSchema = z.object({ serverId: z.string().min(1).max(64) });
const subuserParamSchema = serverIdParamSchema.extend({ subuserId: z.string().min(1).max(64) });

const deletedResponseSchema = z.object({ id: z.string(), deleted: z.literal(true) });
const commandResponseSchema = z.object({ accepted: z.literal(true) });

function actor(request: { auth: { user: AuthenticatedUser } | null }): AuthenticatedUser {
  // Every route here runs behind `authenticate` or `requireServerAccess`, both of which
  // populate `auth`. Throwing beats a non-null assertion: if a route is ever added without
  // one, this fails loudly instead of attributing the action to nobody.
  if (!request.auth) throw unauthenticated();
  return request.auth.user;
}

/**
 * What the caller may do to this server, for the `permissions` field of the response.
 *
 * Resolved per request rather than cached: it depends on the account *and* on the scopes of
 * the credential in use, so the same server answers differently to a browser session and to
 * a read-only API key held by the same person.
 */
async function callerPermissions(
  request: FastifyRequest,
  server: ServerRecord,
): Promise<readonly ServerPermission[]> {
  if (!request.auth) throw unauthenticated();
  return [...(await effectiveServerPermissions(request.auth, server, request.log))];
}

/**
 * Who may rewrite a server's access-control list: its owner, or an admin.
 *
 * These four routes used to sit behind `requireServerAccess('server.update')`, which made
 * `server.update` — meant as "change the memory limit" — into "grant yourself every
 * permission there is, including `server.delete`". A collaborator would simply PATCH their
 * own row. There is no per-server permission that should confer ACL management, so this is
 * deliberately not expressed as one.
 *
 * A restricted API key is refused for the same reason `requireRole` refuses one: the scope
 * vocabulary has no name for "may rewrite who can reach this server", and an unnameable
 * grant must not be assumed.
 */
function requireCollaboratorAdmin(request: FastifyRequest): ServerRecord {
  const auth = request.auth;
  if (!auth) throw unauthenticated();
  assertScope(auth, null);

  const server = requireServer(request);
  if (roleAtLeast(auth.user.role, 'admin')) return server;
  if (server.ownerId === auth.user.id) return server;
  throw forbidden('Only this server’s owner can manage who has access to it.');
}

const serverRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/',
    {
      preHandler: app.requireScope('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'List servers visible to the caller',
        querystring: listServersQuerySchema,
        response: { 200: paginatedSchema(serverSummarySchema) },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return listServers(request.query, actor(request), {
        includePowerPermissions: request.auth?.via === 'jwt' && request.auth.scopes === null,
        ...(request.auth?.via === 'jwt' && { viewer: { auth: request.auth, log: request.log } }),
      });
    },
  );

  app.post(
    '/',
    {
      preHandler: app.requireScope('server.create'),
      schema: {
        tags: ['servers'],
        summary: 'Create a server',
        body: createServerRequestSchema,
        response: { 201: serverSchema },
      },
    },
    async (request, reply) => {
      const wantsPack =
        request.body.blueprintKey === 'minecraft-java' &&
        request.body.variables['TYPE'] === 'MODRINTH';
      if (wantsPack && request.auth?.via !== 'jwt') {
        throw forbidden('Confirm a modpack version from the Platter web interface.');
      }
      const pin = wantsPack
        ? await resolveNewPack(request.body.variables, clientAbortSignal(reply))
        : undefined;
      const scopes = request.auth?.scopes;
      const created = await createServer(
        request.body,
        actor(request),
        request.log,
        pin,
        scopes ? SERVER_PERMISSIONS.filter((permission) => scopes.has(permission)) : undefined,
      );
      await recordAuditFromRequest(request, {
        action: 'server.created',
        targetType: 'server',
        targetId: created.id,
        targetName: created.name,
        metadata: {
          blueprintKey: created.blueprintKey,
          nodeId: created.nodeId,
          ...(pin && { projectId: pin.projectId, versionId: pin.versionId }),
        },
      });
      return reply.code(201).send(created);
    },
  );

  app.get(
    '/:serverId',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'Get one server',
        params: serverIdParamSchema,
        response: { 200: serverSchema },
      },
    },
    async (request) => {
      const server = requireServer(request);
      return loadServerDto(server.id, await callerPermissions(request, server), request.log);
    },
  );

  /**
   * The pack a modpack server runs, with its own artwork.
   *
   * Its own route rather than a field on the server, because resolving it is a request to
   * somebody else's API: on the list response that would put a third-party round trip in
   * front of the dashboard, and the dashboard has to paint whether or not Modrinth is
   * reachable. As a separate call it is cached both ends and its absence costs nothing —
   * the server keeps the game's mark, which is a true picture of it either way.
   */
  app.get(
    '/:serverId/modpack',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'The published modpack this server runs, if any',
        params: serverIdParamSchema,
        response: { 200: z.object({ modpack: serverModpackSchema.nullable() }) },
      },
    },
    async (request) => {
      const server = requireServer(request);
      const pack = modpackFor(server, request.log);
      if (!pack) return { modpack: null };

      const artwork = await resolveModpack(pack, request.log);
      if (!artwork) return { modpack: null };

      return {
        modpack: {
          source: artwork.source,
          ref: artwork.ref,
          title: artwork.title,
          // Same rule as every other registry image: `img-src 'self'` means a raw CDN URL
          // renders as nothing at all, which is indistinguishable from a pack with no art.
          iconUrl: proxiedIconUrl(server.id, artwork.iconUrl),
        },
      };
    },
  );

  app.patch(
    '/:serverId',
    {
      preHandler: app.requireServerAccess('server.update'),
      schema: {
        tags: ['servers'],
        summary: 'Update a server',
        params: serverIdParamSchema,
        body: updateServerRequestSchema,
        response: { 200: serverSchema },
      },
    },
    async (request) => {
      const server = requireServer(request);
      if (!request.auth) throw unauthenticated();
      const updated = await updateServer(server, request.body, request.auth, request.log);
      await recordAuditFromRequest(request, {
        action: 'server.updated',
        targetType: 'server',
        targetId: server.id,
        targetName: updated.name,
        // The changed keys, not the values: a variable can hold an RCON password, and the
        // audit log is readable by every admin.
        metadata: {
          fields: Object.keys(request.body).filter((key) => key !== 'expectedSettingsRevision'),
        },
      });
      return updated;
    },
  );

  app.delete(
    '/:serverId',
    {
      preHandler: app.requireServerAccess('server.delete'),
      schema: {
        tags: ['servers'],
        summary: 'Delete a server, its container and its data',
        params: serverIdParamSchema,
        response: { 200: deletedResponseSchema },
      },
    },
    async (request) => {
      const server = requireServer(request);
      // Audited before the row is gone: afterwards there is no name left to record, and a
      // delete that fails mid-way is exactly the one an operator will come looking for.
      await recordAuditFromRequest(request, {
        action: 'server.deleted',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
      });
      await deleteServer(server.id, actor(request).id);
      return { id: server.id, deleted: true as const };
    },
  );

  app.post(
    '/:serverId/reinstall',
    {
      preHandler: app.requireServerAccess('server.update'),
      schema: {
        tags: ['servers'],
        summary: 'Re-run the blueprint install over the existing data directory',
        params: serverIdParamSchema,
        response: { 200: serverSchema },
      },
    },
    async (request) => {
      const server = requireServer(request);
      await reinstallServer(server.id, actor(request).id);
      await recordAuditFromRequest(request, {
        action: 'server.reinstalled',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
      });
      return loadServerDto(server.id, await callerPermissions(request, server), request.log);
    },
  );

  // -------------------------------------------------------------------------
  // Power
  // -------------------------------------------------------------------------

  /**
   * One route for all four actions rather than four routes, because the legality of an
   * action depends on the *current* status (`ALLOWED_POWER_ACTIONS`), which only the
   * lifecycle can check without a race. The permission, though, is per action — so it is
   * checked here, after the body is parsed, instead of in a preHandler that would have to
   * guess which grant to demand before knowing what was asked for.
   */
  app.post(
    '/:serverId/power',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'Start, stop, restart or kill a server',
        params: serverIdParamSchema,
        body: powerRequestSchema,
        response: { 200: serverSchema },
      },
    },
    async (request) => {
      const server = requireServer(request);
      const { action, force } = request.body;
      const user = actor(request);

      // Re-checked against the action's own grant: `server.view` in the preHandler only
      // got us far enough to read the body and learn which action was asked for. Both the
      // credential's scope and the account's permission have to allow it — an API key
      // scoped for reads must not be able to stop a server just because its owner could.
      const needed = POWER_ACTION_PERMISSION[action];
      assertRequestScope(request, needed);
      const granted = await serverPermissionsFor(server, user, request.log);
      if (!granted?.has(needed)) {
        throw forbidden(`You do not have permission to ${action} this server.`);
      }

      await performPowerAction(server.id, action, user.id, { force });
      await recordAuditFromRequest(request, {
        action: 'server.power',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        metadata: { action, force },
      });
      return loadServerDto(server.id, await callerPermissions(request, server), request.log);
    },
  );

  app.get(
    '/:serverId/world-version',
    {
      preHandler: app.requireServerAccess('files.read'),
      config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
      schema: {
        tags: ['servers'],
        summary:
          'Check the last Minecraft Java version recorded by a stopped server’s primary save',
        params: serverIdParamSchema,
        querystring: z.strictObject({}),
        response: { 200: worldVersionSchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      await assertServerPermission(request, 'server.view');
      return inspectWorldVersion(
        requireServer(request),
        request.auth,
        request.log,
        clientAbortSignal(reply),
      );
    },
  );

  app.get(
    '/:serverId/diagnostics',
    {
      preHandler: app.requireServerAccess('console.read'),
      config: { rateLimit: { max: 12, timeWindow: '1 minute' } },
      schema: {
        tags: ['servers'],
        summary: 'Check recent console lines from one container run',
        params: serverIdParamSchema,
        response: { 200: serverDiagnosticsSchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return getServerDiagnostics(
        requireServer(request),
        request.auth,
        request.log,
        clientAbortSignal(reply),
      );
    },
  );

  app.get(
    '/:serverId/stats',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'Point-in-time resource usage',
        params: serverIdParamSchema,
        response: { 200: serverStatsSchema },
      },
    },
    async (request, reply) => getServerStats(requireServer(request), clientAbortSignal(reply)),
  );

  /**
   * The REST fallback for the console socket, for API keys and any client that cannot hold
   * a websocket open. The reply says the command was accepted, not what the game answered:
   * stdin is one-way, and the output arrives on the console stream like every other line.
   */
  app.post(
    '/:serverId/command',
    {
      preHandler: app.requireServerAccess('console.write'),
      schema: {
        tags: ['servers'],
        summary: 'Send one console command',
        params: serverIdParamSchema,
        body: consoleCommandRequestSchema,
        response: { 202: commandResponseSchema },
      },
    },
    async (request, reply) => {
      const server = requireServer(request);
      assertSendableCommand(server, request.body.command);
      await sendCommand(server.id, request.body.command, actor(request).id);
      await recordAuditFromRequest(request, {
        action: 'server.command',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        // Same reasoning as the server update above: the console is where an operator types
        // `rcon-password …`, and every admin — and every `audit.read` key — reads this.
        metadata: { command: redactCommand(request.body.command) },
      });
      return reply.code(202).send({ accepted: true as const });
    },
  );

  // -------------------------------------------------------------------------
  // Subusers
  //
  // `server.view` on the preHandler, not `server.update`: the real gate is
  // `requireCollaboratorAdmin` in each handler, and resolving the server first is what
  // keeps "no relationship to this server" answering 404 rather than 403.
  // -------------------------------------------------------------------------

  app.get(
    '/:serverId/subusers',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'List collaborators',
        params: serverIdParamSchema,
        response: { 200: z.array(serverSubuserSchema) },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return listSubusers(requireCollaboratorAdmin(request), actor(request).id, request.log);
    },
  );

  app.post(
    '/:serverId/subusers',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'Invite a collaborator',
        params: serverIdParamSchema,
        body: upsertSubuserRequestSchema,
        response: { 201: serverSubuserSchema },
      },
    },
    async (request, reply) => {
      const server = requireCollaboratorAdmin(request);
      const subuser = await addSubuser(
        server,
        actor(request).id,
        request.body.email,
        request.body.permissions,
        request.log,
      );
      await recordAuditFromRequest(request, {
        action: 'server.subuser_added',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        metadata: { email: subuser.email, permissions: subuser.permissions },
      });
      return reply.code(201).send(subuser);
    },
  );

  app.patch(
    '/:serverId/subusers/:subuserId',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: "Change a collaborator's permissions",
        params: subuserParamSchema,
        body: updateSubuserRequestSchema,
        response: { 200: serverSubuserSchema },
      },
    },
    async (request) => {
      const server = requireCollaboratorAdmin(request);
      const subuser = await updateSubuser(
        server,
        actor(request).id,
        request.params.subuserId,
        request.body,
        request.log,
      );
      app.consoleGrants.changed(subuser.userId, server.id);
      await recordAuditFromRequest(request, {
        action: 'server.subuser_updated',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        metadata: { email: subuser.email, permissions: subuser.permissions },
      });
      return subuser;
    },
  );

  app.delete(
    '/:serverId/subusers/:subuserId',
    {
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['servers'],
        summary: 'Remove a collaborator',
        params: subuserParamSchema,
        response: { 200: deletedResponseSchema },
      },
    },
    async (request) => {
      const server = requireCollaboratorAdmin(request);
      const removed = await removeSubuser(server, actor(request).id, request.params.subuserId);
      app.consoleGrants.changed(removed.userId, server.id);
      await recordAuditFromRequest(request, {
        action: 'server.subuser_removed',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        metadata: { email: removed.email },
      });
      return { id: request.params.subuserId, deleted: true as const };
    },
  );
};

export default serverRoutes;
