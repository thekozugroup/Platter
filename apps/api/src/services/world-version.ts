import { minecraftReleaseSchema, type WorldVersion } from '@platter/shared';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { compareMinecraftVersions } from '../blueprints/minecraft-java.js';
import { writeTransaction } from '../db.js';
import { badRequest, conflict, forbidden, invalidState, unauthenticated } from '../lib/errors.js';
import { runNative } from '../lib/native.js';
import { serverDataDir } from '../lib/paths.js';
import { workerPool } from '../lib/worker-pool.js';
import { getDriver } from '../orchestration/registry.js';
import { assertScope, liveActor, type AuthContext, type ServerRecord } from '../plugins/auth.js';
import { stopped, withIdleServerLock } from './lifecycle.js';
import { serverPermissionsFor } from './servers.js';

const reportSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('known'),
    version: minecraftReleaseSchema,
    dataVersion: z.number().int().positive().max(2_147_483_647),
  }),
  z.strictObject({ status: z.enum(['missing', 'ambiguous', 'unsupported', 'unavailable']) }),
]);

// An unreadable or malformed LEVEL must never silently pick “world”.
const settingsSchema = z.object({
  LEVEL: z.string().max(64).default('world'),
  VERSION: z.string().optional(),
  OVERRIDE_SERVER_PROPERTIES: z.enum(['true', 'false']).default('true'),
});

function readSettings(raw: string) {
  try {
    const result = settingsSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

const check = workerPool(2, 8, 'Too many save checks. Try again shortly.');
const changed = () => conflict('The server changed. Check the saved version again.');

async function verifyRead(
  server: ServerRecord,
  auth: AuthContext,
  log: FastifyBaseLogger,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  await writeTransaction(async (tx) => {
    const actor = await liveActor(tx, auth);
    assertScope(actor, 'server.view');
    assertScope(actor, 'files.read');
    const current = await tx.server.findFirst({
      where: {
        id: server.id,
        nodeId: server.nodeId,
        ownerId: server.ownerId,
        containerId: server.containerId,
        blueprintKey: server.blueprintKey,
        variables: server.variables,
        status: server.status,
        suspended: false,
        updatedAt: server.updatedAt,
      },
      select: { id: true, ownerId: true },
    });
    if (!current) throw changed();
    const held = await serverPermissionsFor(current, actor.user, log, tx);
    if (!held?.has('files.read') || !held.has('server.view'))
      throw forbidden('You can no longer read this server’s files.');
  });
  signal.throwIfAborted();
}

/** Inspect the primary save on demand. We cannot use withStoppedServer
 * here: that helper cancels pending restarts after a successful change.
 * A read must leave the crash supervisor alone. */
export async function inspectWorldVersion(
  server: ServerRecord,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
  signal: AbortSignal,
): Promise<WorldVersion> {
  if (!auth) throw unauthenticated();
  if (server.blueprintKey !== 'minecraft-java')
    throw badRequest('Saved versions are available for Minecraft Java servers.');
  const stopFirst = () => invalidState('Stop the server before checking its saved version.');
  if (server.suspended || !['offline', 'crashed', 'install_failed'].includes(server.status))
    throw stopFirst();
  const settings = readSettings(server.variables);
  const configured = minecraftReleaseSchema.safeParse(settings?.VERSION);
  const targetVersion = configured.success ? configured.data : null;
  return check(async () => {
    const driver = await getDriver(server.nodeId);
    signal.throwIfAborted();
    await driver.assertDataMount(server.id);
    signal.throwIfAborted();
    return withIdleServerLock(server.id, async () => {
      const before = await driver.inspect(server.id, signal);
      if (!stopped(before)) throw stopFirst();
      if (before.exists && (!before.id || before.id !== server.containerId)) throw changed();
      await verifyRead(server, auth, log, signal);
      const report = settings
        ? await runNative(
            'platter-storage',
            [
              JSON.stringify({
                op: 'worldVersion',
                root: serverDataDir(server.id),
                level: settings.LEVEL,
                overrideProperties: settings.OVERRIDE_SERVER_PROPERTIES === 'true',
              }),
            ],
            reportSchema,
            { timeoutMs: 5_000, signal, maxBuffer: 4096 },
          )
        : { status: 'ambiguous' as const };
      const after = await driver.inspect(server.id, signal);
      if (
        !stopped(after) ||
        after.exists !== before.exists ||
        before.id !== after.id ||
        after.startedAt !== before.startedAt ||
        after.finishedAt !== before.finishedAt
      )
        throw changed();
      await verifyRead(server, auth, log, signal);
      const base = { serverId: server.id, checkedAt: new Date().toISOString(), targetVersion };
      if (report.status !== 'known') return { ...base, ...report };
      const order =
        targetVersion === null ? null : compareMinecraftVersions(report.version, targetVersion);
      const relation =
        order === null ? 'unknown' : order === 0 ? 'same' : order > 0 ? 'newer' : 'older';
      return { ...base, ...report, relation } satisfies WorldVersion;
    });
  }, signal);
}
