import { randomUUID } from 'node:crypto';
import type { Prisma, ModpackWatch as Watch } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import {
  modpackWatchPinSchema,
  modpackUpdateSummarySchema,
  roleAtLeast,
  type ModpackWatch,
  watchBadge,
  type ModpackWatchBadge,
  type ModpackWatchPin,
  type ModpackUpdateSummary,
  type SetModpackWatchRequest,
} from '@platter/shared';
import { prisma, writeTransaction } from '../db.js';
import { conflict, forbidden, invalidState, notFound } from '../lib/errors.js';
import { parseServerVariables } from '../lib/server-variables.js';
import { liveActor, type AuthContext } from '../plugins/auth.js';

export const watchSelect = {
  id: true,
  ownerId: true,
  blueprintKey: true,
  variables: true,
  suspended: true,
  status: true,
  owner: { select: { suspended: true } },
  modpackWatch: { include: { actor: { select: { role: true, suspended: true } } } },
} satisfies Prisma.ServerSelect;
export type WatchServer = Prisma.ServerGetPayload<{ select: typeof watchSelect }>;

// Read only canonical IDs. Manual checks can resolve legacy URLs, slugs and
// moving releases. Background checks must never inherit these ambiguities.
function pinOf(row: WatchServer, log: FastifyBaseLogger) {
  if (row.blueprintKey !== 'minecraft-java') return null;
  const v = parseServerVariables(row.variables, row.id, log);
  if (
    v['TYPE']?.trim().toUpperCase() !== 'MODRINTH' ||
    ['LATEST', 'SNAPSHOT'].includes(v['VERSION']?.toUpperCase() ?? '')
  )
    return null;
  const parsed = modpackWatchPinSchema.safeParse({
    projectId: v['MODRINTH_MODPACK'],
    versionId: v['MODRINTH_VERSION'],
    gameVersion: v['VERSION'],
    loader: v['MODRINTH_LOADER'],
  });
  return parsed.success ? parsed.data : null;
}

function matches(pin: ModpackWatchPin, watch: Watch | ModpackWatchPin) {
  return (
    pin.projectId === watch.projectId &&
    pin.versionId === watch.versionId &&
    pin.gameVersion === watch.gameVersion &&
    pin.loader === watch.loader
  );
}

function inactive(row: WatchServer) {
  return row.suspended || row.owner.suspended || row.status === 'deleting';
}

export function eligibleWatch(row: WatchServer, log: FastifyBaseLogger) {
  const watch = row.modpackWatch;
  if (
    !watch?.nextCheckAt ||
    !watch.actor ||
    watch.actor.suspended ||
    inactive(row) ||
    watch.ownerId !== row.ownerId ||
    (watch.actorId !== row.ownerId && watch.actor.role !== 'owner' && watch.actor.role !== 'admin')
  )
    return null;
  const pin = pinOf(row, log);
  return pin && matches(pin, watch) ? { watch, pin } : null;
}

function label(value: string, fallback: string) {
  return (
    Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim())
      .slice(0, 128)
      .join('') || fallback
  );
}

// Strip all extra fields from cached data and bound the only public display labels.
export function watchSummary(
  raw: unknown,
  pin: ModpackWatchPin,
  status: string,
): ModpackUpdateSummary | null {
  const parsed = modpackUpdateSummarySchema.safeParse(raw);
  if (!parsed.success) return null;
  const { project, current, update } = parsed.data;
  if (
    project.id !== pin.projectId ||
    (status === 'ok' ? current?.id !== pin.versionId : status !== 'unknown' || current || update)
  )
    return null;
  const release = (r: typeof current) =>
    r && { id: r.id, versionNumber: label(r.versionNumber, r.id) };
  return {
    project: { id: project.id, title: label(project.title, project.id) },
    current: release(current),
    update: release(update),
  };
}

function present(row: WatchServer, log: FastifyBaseLogger): ModpackWatch {
  const watch = row.modpackWatch;
  const pin = pinOf(row, log);
  const response: ModpackWatch = {
    serverId: row.id,
    pin,
    revision: watch?.revision ?? null,
    state: pin ? 'off' : 'unsupported',
    nextCheckAt: null,
    checkedAt: null,
    status: null,
    summary: null,
  };
  if (!pin || !watch?.actorId || watch.ownerId !== row.ownerId) return response;
  if (!eligibleWatch(row, log)) return { ...response, state: 'paused' };
  response.state = 'on';
  response.nextCheckAt = watch.nextCheckAt!.toISOString();
  if (!watch.checkedAt) return response;
  // A process that died after reserving today's check must not leave a
  // false success, or replay that attempt. A catalog read has a 20s cap.
  if (watch.status === 'checking' && Date.now() - watch.checkedAt.getTime() < 60_000)
    return response;
  response.checkedAt = watch.checkedAt.toISOString();
  if (watch.status === 'ok' || watch.status === 'unknown') {
    try {
      response.summary = watchSummary(JSON.parse(watch.summary ?? 'null'), pin, watch.status);
    } catch {
      /* damaged cache */
    }
    response.status = response.summary ? watch.status : 'failed';
  } else response.status = watch.status === 'incompatible' ? 'incompatible' : 'failed';
  return response;
}

type ListedServer = Pick<WatchServer, 'id' | 'ownerId' | 'blueprintKey' | 'variables'>;

/** The sidebar polls frequently. Select only saved watches, in a batch,
 * without starting a SQLite write transaction or a registry request.
 * Check the viewer after the reads and drop rows changed between queries. */
export async function listWatchBadges(
  servers: readonly ListedServer[],
  auth: AuthContext | null,
  log: FastifyBaseLogger,
): Promise<Map<string, ModpackWatchBadge>> {
  const badges = new Map<string, ModpackWatchBadge>();
  if (auth?.via !== 'jwt') return badges;
  const admin = roleAtLeast(auth.user.role, 'admin');
  const candidates = new Map(
    servers
      .filter(
        (server) =>
          server.blueprintKey === 'minecraft-java' && (admin || server.ownerId === auth.user.id),
      )
      .map((server) => [server.id, server]),
  );
  if (!candidates.size) return badges;
  const watched = await prisma.server.findMany({
    where: {
      id: { in: [...candidates.keys()] },
      modpackWatch: { is: { actorId: { not: null } } },
    },
    select: watchSelect,
  });
  if (!watched.length) return badges;
  const { user } = await liveActor(prisma, auth);
  for (const row of watched) {
    const original = candidates.get(row.id);
    if (
      !original ||
      original.ownerId !== row.ownerId ||
      original.variables !== row.variables ||
      original.blueprintKey !== row.blueprintKey ||
      (row.ownerId !== user.id && !roleAtLeast(user.role, 'admin'))
    )
      continue;
    const badge = watchBadge(present(row, log));
    if (badge) badges.set(row.id, badge);
  }
  return badges;
}

export async function cachedModpackWatches(
  serverIds: readonly string[],
  auth: AuthContext | null,
  log: FastifyBaseLogger,
): Promise<Map<string, ModpackWatch>> {
  if (!serverIds.length || auth?.via !== 'jwt') return new Map();
  return writeTransaction(async (tx) => {
    const { user } = await liveActor(tx, auth);
    const rows = await tx.server.findMany({
      where: {
        id: { in: [...serverIds] },
        ...(!roleAtLeast(user.role, 'admin') && { ownerId: user.id }),
      },
      select: watchSelect,
    });
    return new Map(rows.map((row) => [row.id, present(row, log)]));
  });
}

export async function readWatch(
  serverId: string,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
) {
  const watch = (await cachedModpackWatches([serverId], auth, log)).get(serverId);
  if (!watch)
    throw forbidden(
      'Only the server owner or an administrator can manage daily checks in the web interface.',
    );
  return watch;
}

function cleared() {
  return {
    revision: randomUUID(),
    ownerId: null,
    actorId: null,
    projectId: null,
    versionId: null,
    gameVersion: null,
    loader: null,
    nextCheckAt: null,
    checkedAt: null,
    summary: null,
    status: null,
  };
}

/** Stop future provider requests and invalidate any open confirmation.
 * A later grant restoration cannot revive the old authorization. */
export async function pausePackChecks(
  tx: Prisma.TransactionClient,
  where: Prisma.ModpackWatchWhereInput,
) {
  await tx.modpackWatch.updateMany({
    where: { ...where, nextCheckAt: { not: null } },
    data: {
      revision: randomUUID(),
      nextCheckAt: null,
      checkedAt: null,
      status: null,
      summary: null,
    },
  });
}

export async function retireWatch(tx: Prisma.TransactionClient, serverId: string) {
  await tx.modpackWatch.updateMany({ where: { serverId }, data: cleared() });
}

export async function setWatch(
  serverId: string,
  input: SetModpackWatchRequest,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
) {
  if (auth?.via !== 'jwt') throw forbidden('Manage daily checks from the Platter web interface.');
  await writeTransaction(async (tx) => {
    const { user } = await liveActor(tx, auth);
    const row = await tx.server.findUnique({ where: { id: serverId }, select: watchSelect });
    if (!row) throw notFound('server');
    if (row.ownerId !== user.id && !roleAtLeast(user.role, 'admin'))
      throw forbidden('Only the server owner or an administrator can manage daily checks.');
    if ((row.modpackWatch?.revision ?? null) !== input.expectedRevision)
      throw conflict('Daily checks changed. Refresh this server and review the current setting.');
    if (!input.enabled) {
      if (row.modpackWatch) await retireWatch(tx, serverId);
      else if (pinOf(row, log)) await tx.modpackWatch.create({ data: { serverId, ...cleared() } });
      return;
    }
    if (inactive(row)) throw invalidState('Daily checks require an active server and owner.');
    const pin = pinOf(row, log);
    if (!pin || !matches(pin, input.pin))
      throw conflict(
        'The configured pack changed. Review the current pin before enabling daily checks.',
      );
    if (eligibleWatch(row, log)) return;
    const data = {
      ...cleared(),
      actorId: user.id,
      ownerId: row.ownerId,
      ...pin,
      nextCheckAt: new Date(),
    };
    await tx.modpackWatch.upsert({
      where: { serverId },
      create: { serverId, ...data },
      update: data,
    });
  });
}
