import type { FastifyPluginAsync } from 'fastify';
import auditRoutes from './audit.js';
import authRoutes from './auth.js';
import backupRoutes from './backups.js';
import blueprintRoutes from './blueprints.js';
import { browserDownloads } from './downloads.js';
import fileRoutes from './files.js';
import mcpRoutes from './mcp.js';
import metricsRoutes from './metrics.js';
import modpackRoutes from './modpacks.js';
import modRoutes from './mods.js';
import networkRoutes from './network.js';
import nodeRoutes from './nodes.js';
import playerRoutes from './players.js';
import proposalRoutes from './proposals.js';
import scheduleRoutes from './schedules.js';
import serverRoutes from './servers.js';
import systemRoutes from './system.js';
import userRoutes from './users.js';

/**
 * The whole HTTP surface, mounted under `API_PREFIX` by `buildApp`.
 *
 * Each module owns one prefix and nothing outside it. The nested prefixes carry
 * `:serverId`, which is what lets `requireServerAccess` resolve the server from params
 * without every handler re-reading it.
 */
const routes: FastifyPluginAsync = async (app) => {
  const downloads = browserDownloads();
  await app.register(downloads.routes);
  await app.register(authRoutes, { prefix: '/auth', revokeDownloads: downloads.revoke });
  await app.register(serverRoutes, { prefix: '/servers' });
  await app.register(fileRoutes, { prefix: '/servers/:serverId/files' });
  await app.register(backupRoutes, { prefix: '/servers/:serverId/backups' });
  await app.register(scheduleRoutes, { prefix: '/servers/:serverId/schedules' });
  await app.register(playerRoutes, { prefix: '/servers/:serverId/players' });
  await app.register(modpackRoutes);
  await app.register(modRoutes, { prefix: '/servers/:serverId/mods' });
  await app.register(proposalRoutes, { prefix: '/servers/:serverId/proposals' });
  await app.register(metricsRoutes, { prefix: '/servers/:serverId/metrics' });
  await app.register(blueprintRoutes, { prefix: '/blueprints' });
  await app.register(nodeRoutes, { prefix: '/nodes' });
  await app.register(userRoutes, { prefix: '/users' });
  await app.register(auditRoutes, { prefix: '/audit' });
  await app.register(systemRoutes, { prefix: '/system' });
  // The MCP transport is not REST and carries its own JSON-RPC envelope; it lives under
  // the API prefix so a single base URL and API key cover both surfaces.
  await app.register(mcpRoutes, { prefix: '/mcp' });
  // No prefix: `networkRoutes` spans both `/servers/:serverId/network` and the node-wide
  // `/network/zone`, so it cannot sit under a single one.
  //
  // The console is NOT here — `WS_PATH` is an absolute path the web client hardcodes
  // (`/ws/servers/:id/console`), and this whole plugin is mounted under `API_PREFIX`.
  // Registering it here would serve it at `/api/v1/ws/...`, which nothing dials.
  // `buildApp` registers it at the root instead.
  await app.register(networkRoutes);
};

export default routes;
