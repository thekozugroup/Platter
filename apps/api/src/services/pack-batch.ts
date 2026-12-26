import { PlatterError, roleAtLeast, type ModpackUpdateBatchResponse } from '@platter/shared';
import type { FastifyBaseLogger } from 'fastify';
import { writeTransaction } from '../db.js';
import { unauthenticated } from '../lib/errors.js';
import { inspectModpackUpdates } from '../mods/modpack-catalog.js';
import { assertScope, liveActor, type AuthContext } from '../plugins/auth.js';
import { configuredPack } from './modpack-versions.js';
import { parseServerPermissions } from './servers.js';

type Row = ModpackUpdateBatchResponse['results'][number];

/** Only one public project per request. Read grants in bulk in the same
 * snapshot as the actor and pins. A missing or revoked server has the
 * same response as an invalid pack, with no project or version details. */
async function allowedPacks(
  ids: string[],
  auth: AuthContext,
  log: FastifyBaseLogger,
  signal: AbortSignal,
) {
  return writeTransaction(async (tx) => {
    signal.throwIfAborted();
    const active = await liveActor(tx, auth);
    assertScope(active, 'server.view');
    const { user } = active;
    const admin = roleAtLeast(user.role, 'admin');
    const rows = await tx.server.findMany({
      where: {
        id: { in: ids },
        blueprintKey: 'minecraft-java',
        ...(!admin && { OR: [{ ownerId: user.id }, { subusers: { some: { userId: user.id } } }] }),
      },
      select: {
        id: true,
        ownerId: true,
        blueprintKey: true,
        variables: true,
        subusers: { where: { userId: user.id }, select: { permissions: true } },
      },
    });
    return rows.flatMap((row) => {
      if (
        !admin &&
        row.ownerId !== user.id &&
        !parseServerPermissions(row.subusers[0]?.permissions ?? '[]', row.id, log).includes(
          'server.view',
        )
      )
        return [];
      try {
        const { pack } = configuredPack(row, log);
        return [{ ...pack, serverId: row.id, ownerId: row.ownerId, variables: row.variables }];
      } catch (error) {
        if (error instanceof PlatterError && error.code === 'bad_request') return [];
        throw error;
      }
    });
  });
}

export async function checkPackBatch(
  ids: string[],
  auth: AuthContext | null,
  log: FastifyBaseLogger,
  signal: AbortSignal,
): Promise<ModpackUpdateBatchResponse> {
  if (!auth) throw unauthenticated();
  const checked = await inspectModpackUpdates(
    (combined) => allowedPacks(ids, auth, log, combined),
    signal,
  );
  const latest = new Map(
    (await allowedPacks(ids, auth, log, signal)).map((item) => [item.serverId, item]),
  );
  signal.throwIfAborted();
  const byId = new Map(checked.map((entry) => [entry.item.serverId, entry]));
  const results = ids.map((serverId): Row => {
    const entry = byId.get(serverId);
    const active = latest.get(serverId);
    if (
      !entry ||
      !active ||
      entry.item.ownerId !== active.ownerId ||
      entry.item.variables !== active.variables
    )
      return { serverId, status: 'unavailable', summary: null };
    const { project, result } = entry;
    switch (result.status) {
      case 'incompatible':
        return { serverId, status: 'incompatible', summary: null };
      case 'unknown':
        return { serverId, status: 'unknown', summary: { project, current: null, update: null } };
      case 'ok':
        return {
          serverId,
          status: 'ok',
          summary: { project, current: result.current, update: result.update },
        };
    }
  });
  return { results };
}
