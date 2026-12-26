import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  modpackWatchSchema,
  setModpackWatchRequestSchema,
  checkModpackFilesRequestSchema,
  modpackFileCheckSchema,
  compareModpackRequestSchema,
  modpackComparisonSchema,
  modpackDetailSchema,
  modpackPreviewSchema,
  modpackProjectIdSchema,
  previewModpackRequestSchema,
  modpackProjectRefSchema,
  modpackSearchQuerySchema,
  modpackSearchSchema,
  modpackUpdateSummarySchema,
  modpackUpdateBatchRequestSchema,
  modpackUpdateBatchResponseSchema,
  pinModpackRequestSchema,
  serverSchema,
} from '@platter/shared';
import { forbidden } from '../lib/errors.js';
import { inspectModpack, searchModpacks } from '../mods/modpack-catalog.js';
import { assertServerPermission, requireServer } from '../plugins/auth.js';
import { previewModpack } from '../mods/pack-comparison.js';
import { readWatch, setWatch } from '../services/modpack-watch.js';
import { checkPackBatch } from '../services/pack-batch.js';
import { recordAuditFromRequest } from '../services/audit.js';
import {
  changePackVersion,
  checkPackFiles,
  checkPackVersions,
  checkPackUpdate,
  comparePackVersions,
} from '../services/modpack-versions.js';
import type { Prisma } from '@prisma/client';
import { assertPackAccess, PACK_WRITE_PERMISSIONS } from '../services/servers.js';
import { clientAbortSignal } from '../lib/client-abort.js';
import { withProxiedIcon } from './mods.js';

const serverParams = z.object({ serverId: z.string().min(1).max(64) });
const versionsQuery = z.object({ requestedVersion: z.string().trim().min(1).max(64).optional() });
const reviewQuery = versionsQuery.extend({
  includeReleaseNotes: z
    .enum(['true', 'false'])
    .optional()
    .describe('Include plain text previews and the number of stable builds skipped by a change.'),
});
const config = { rateLimit: { max: 40, timeWindow: '1 minute' } };
// The image proxy verifies signed scopes and public CDN origins. The catalog
// has its own scope because no server exists yet during creation.
const catalogScope = 'modpack-catalog';

const modpackRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.get(
    '/modpacks/modrinth',
    {
      config,
      preHandler: app.requireScope('server.create'),
      schema: {
        tags: ['mods'],
        summary: 'Find server-compatible Modrinth packs',
        querystring: modpackSearchQuerySchema,
        response: { 200: modpackSearchSchema },
      },
    },
    async (request, reply) => {
      const result = await searchModpacks(request.query, clientAbortSignal(reply));
      return { ...result, hits: result.hits.map((hit) => withProxiedIcon(catalogScope, hit)) };
    },
  );

  app.get(
    '/modpacks/modrinth/:project',
    {
      config,
      preHandler: app.requireScope('server.create'),
      schema: {
        tags: ['mods'],
        summary: 'List installable releases of a Modrinth pack',
        params: z.object({ project: modpackProjectRefSchema }),
        querystring: versionsQuery,
        response: { 200: modpackDetailSchema },
      },
    },
    async (request, reply) => {
      const result = await inspectModpack(
        {
          projectRef: request.params.project,
          ...(request.query.requestedVersion && {
            requestedVersion: request.query.requestedVersion,
          }),
        },
        clientAbortSignal(reply),
      );
      return { ...result, project: withProxiedIcon(catalogScope, result.project) };
    },
  );

  app.post(
    '/modpacks/modrinth/:project/preview',
    {
      config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
      preHandler: app.requireScope('server.create'),
      schema: {
        tags: ['mods'],
        summary: 'Preview a verified Modrinth release before creating a server',
        params: z.object({ project: modpackProjectIdSchema }),
        body: previewModpackRequestSchema,
        response: { 200: modpackPreviewSchema },
      },
    },
    async (request, reply) => {
      if (request.auth?.via !== 'jwt')
        throw forbidden('Preview a pack from the Platter web interface.');
      reply.header('Cache-Control', 'no-store');
      return previewModpack(
        request.auth.user.id,
        request.params.project,
        request.body,
        clientAbortSignal(reply),
      );
    },
  );

  app.post(
    '/modpacks/updates',
    {
      // Up to twelve distinct pairs per 24-server page, two pages per minute.
      config: { rateLimit: { max: 24, timeWindow: '1 minute' } },
      preHandler: app.requireScope('server.view'),
      schema: {
        tags: ['mods'],
        summary: 'Check several servers on the same Modrinth project with one catalog lookup',
        body: modpackUpdateBatchRequestSchema,
        response: { 200: modpackUpdateBatchResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return checkPackBatch(
        request.body.serverIds,
        request.auth,
        request.log,
        clientAbortSignal(reply),
      );
    },
  );

  app.get(
    '/servers/:serverId/modpack/watch',
    {
      config,
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['mods'],
        summary: 'Read the saved daily pack check without contacting Modrinth',
        params: serverParams,
        response: { 200: modpackWatchSchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return readWatch(request.params.serverId, request.auth, request.log);
    },
  );

  app.put(
    '/servers/:serverId/modpack/watch',
    {
      config,
      preHandler: app.requireServerAccess('server.update'),
      schema: {
        tags: ['mods'],
        summary: 'Manage daily release metadata checks for the configured pin',
        params: serverParams,
        body: setModpackWatchRequestSchema,
        response: { 200: modpackWatchSchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const server = requireServer(request);
      await setWatch(server.id, request.body, request.auth, request.log);
      await recordAuditFromRequest(request, {
        action: 'server.updated',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        metadata: { fields: ['modpackWatch'], enabled: request.body.enabled },
      });
      return readWatch(server.id, request.auth, request.log);
    },
  );

  // The server list needs two labels, not the full history of up to 200 releases.
  // Always resolve from the caller's permitted server, never a supplied project.
  app.get(
    '/servers/:serverId/modpack/update',
    {
      // Two complete 24-server pages per minute per IP.
      config: { rateLimit: { max: 48, timeWindow: '1 minute' } },
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['mods'],
        summary: 'Check a configured Modrinth pack for a newer compatible stable release',
        params: serverParams,
        response: { 200: modpackUpdateSummarySchema },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return checkPackUpdate(
        requireServer(request),
        request.auth,
        request.log,
        clientAbortSignal(reply),
      );
    },
  );

  app.get(
    '/servers/:serverId/modpack/versions',
    {
      config,
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['mods'],
        summary:
          'Check for compatible updates or look up a specific release of the configured pack',
        params: serverParams,
        querystring: reviewQuery,
        response: { 200: modpackDetailSchema },
      },
    },
    async (request, reply) => {
      const server = requireServer(request);
      const result = await checkPackVersions(
        server,
        request.auth,
        request.log,
        clientAbortSignal(reply),
        request.query.requestedVersion,
        request.query.includeReleaseNotes === 'true',
      );
      return { ...result, project: withProxiedIcon(server.id, result.project) };
    },
  );

  app.post(
    '/servers/:serverId/modpack/check-files',
    {
      config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
      preHandler: app.requireServerAccess('server.view'),
      schema: {
        tags: ['mods'],
        summary:
          'Check required JARs and optionally list filenames absent from the configured pack',
        params: serverParams,
        body: checkModpackFilesRequestSchema,
        response: { 200: modpackFileCheckSchema },
      },
    },
    async (request, reply) => {
      if (request.auth?.via !== 'jwt')
        throw forbidden('Check server mods from the Platter web interface.');
      const actor = request.auth;
      const checkReadAccess = (db?: Prisma.TransactionClient) =>
        assertPackAccess(
          requireServer(request),
          actor,
          ['server.view', 'files.read'],
          request.log,
          db,
        );
      await checkReadAccess();
      reply.header('Cache-Control', 'no-store');
      return checkPackFiles(
        requireServer(request),
        request.body,
        request.log,
        clientAbortSignal(reply),
        checkReadAccess,
      );
    },
  );

  app.post(
    '/servers/:serverId/modpack/compare',
    {
      config: { rateLimit: { max: 4, timeWindow: '1 minute' } },
      preHandler: app.requireServerAccess('server.update'),
      schema: {
        tags: ['mods'],
        summary: 'Compare pack indexes, bundled server overrides and loader versions',
        description:
          'With checkLocalConfig enabled, compare local config and defaultconfigs files ' +
          'named by the bundled overrides. Requires files.read in addition to normal comparison permissions.',
        params: serverParams,
        body: compareModpackRequestSchema,
        response: { 200: modpackComparisonSchema },
      },
    },
    async (request, reply) => {
      if (request.auth?.via !== 'jwt')
        throw forbidden('Compare modpack releases from the Platter web interface.');
      const actor = request.auth;
      const checkAccess = (db?: Prisma.TransactionClient) =>
        assertPackAccess(
          requireServer(request),
          actor,
          request.body.checkLocalConfig
            ? [...PACK_WRITE_PERMISSIONS, 'files.read']
            : PACK_WRITE_PERMISSIONS,
          request.log,
          db,
        );
      await checkAccess();
      reply.header('Cache-Control', 'no-store');
      return comparePackVersions(
        requireServer(request),
        request.body,
        request.log,
        clientAbortSignal(reply),
        checkAccess,
      );
    },
  );

  app.post(
    '/servers/:serverId/modpack/version',
    {
      config,
      preHandler: app.requireServerAccess('server.update'),
      schema: {
        tags: ['mods'],
        summary: 'Stage a verified Modrinth release for the next start',
        params: serverParams,
        body: pinModpackRequestSchema,
        response: { 200: serverSchema },
      },
    },
    async (request, reply) => {
      if (request.auth?.via !== 'jwt')
        throw forbidden('Confirm a modpack version from the Platter web interface.');
      await assertServerPermission(request, 'files.write');
      await assertServerPermission(request, 'server.view');
      const server = requireServer(request);
      const { pin, updated } = await changePackVersion(
        server,
        request.body,
        request.log,
        clientAbortSignal(reply),
        request.auth,
      );
      await recordAuditFromRequest(request, {
        action: 'server.updated',
        targetType: 'server',
        targetId: server.id,
        targetName: server.name,
        metadata: {
          fields: ['modpack'],
          projectId: pin.projectId,
          versionId: pin.versionId,
          previousVersion: request.body.expectedVersion,
        },
      });
      return updated;
    },
  );
};
export default modpackRoutes;
