import type { FastifyBaseLogger } from 'fastify';
import type { Prisma } from '@prisma/client';
import type { ModpackWatchPin } from '@platter/shared';
import { prisma, writeTransaction } from '../db.js';
import { conflict } from '../lib/errors.js';
import { inspectModpackUpdates } from '../mods/modpack-catalog.js';
import {
  eligibleWatch,
  pausePackChecks,
  watchSelect,
  watchSummary,
  type WatchServer,
} from './modpack-watch.js';

const day = 86_400_000;
const orderBy = [
  { nextCheckAt: 'asc' },
  { serverId: 'asc' },
] satisfies Prisma.ModpackWatchOrderByWithRelationInput[];
type Claim = { serverId: string; revision: string; pin: ModpackWatchPin };
type Outcome = { status: 'ok' | 'unknown' | 'incompatible' | 'failed'; summary: string | null };
const failed: Outcome = { status: 'failed', summary: null };

// Pause observed grant loss permanently. Only a fresh, explicit user action
// can make a paused row due again. Never expose an old result for a new pin.
async function authorized(
  tx: Prisma.TransactionClient,
  rows: WatchServer[],
  log: FastifyBaseLogger,
) {
  const active: Claim[] = [];
  const pause: string[] = [];
  for (const row of rows) {
    const current = eligibleWatch(row, log);
    if (!current) pause.push(row.id);
    else active.push({ serverId: row.id, revision: current.watch.revision, pin: current.pin });
  }
  if (pause.length) await pausePackChecks(tx, { serverId: { in: pause } });
  return active;
}

async function reserve(projectId: string, at: Date, signal: AbortSignal, log: FastifyBaseLogger) {
  return writeTransaction(async (tx) => {
    signal.throwIfAborted();
    const due = await tx.modpackWatch.findMany({
      where: { projectId, nextCheckAt: { lte: at } },
      orderBy,
      take: 24,
      select: { server: { select: watchSelect } },
    });
    const active = await authorized(
      tx,
      due.map((item) => item.server),
      log,
    );
    signal.throwIfAborted();
    // Claim before egress. A crash after this point cannot replay a request
    // on restart or leave yesterday's successful result on screen.
    if (active.length)
      await tx.modpackWatch.updateMany({
        where: { serverId: { in: active.map((item) => item.serverId) } },
        data: {
          nextCheckAt: new Date(at.getTime() + day),
          checkedAt: at,
          status: 'checking',
          summary: null,
        },
      });
    return active;
  });
}

async function current(
  tx: Prisma.TransactionClient,
  claims: Claim[],
  at: Date,
  log: FastifyBaseLogger,
) {
  const rows = await tx.server.findMany({
    where: {
      id: { in: claims.map((c) => c.serverId) },
      modpackWatch: { status: 'checking', checkedAt: at },
    },
    select: watchSelect,
  });
  const same = rows.filter((row) =>
    claims.some((c) => c.serverId === row.id && c.revision === row.modpackWatch?.revision),
  );
  return authorized(tx, same, log);
}

/** At most one project per turn. No write transaction or catalog admission
 * for an idle installation. The oldest due item wins, even after downtime. */
export async function checkDueModpacks(log: FastifyBaseLogger, signal: AbortSignal) {
  signal.throwIfAborted();
  const head = await prisma.modpackWatch.findFirst({
    where: { nextCheckAt: { lte: new Date() }, projectId: { not: null } },
    orderBy,
    select: { projectId: true },
  });
  if (!head || head.projectId === null) return;
  const projectId = head.projectId;
  let claims: Claim[] = [];
  const outcomes = new Map<string, Outcome>();
  const at = new Date();
  try {
    const checked = await inspectModpackUpdates(
      async (combined) => {
        claims = await reserve(projectId, at, combined, log);
        return claims.map(({ serverId, pin }) => ({
          serverId,
          projectRef: pin.projectId,
          currentVersion: pin.versionId,
          loader: pin.loader,
          gameVersion: pin.gameVersion,
          pin,
        }));
      },
      signal,
      async (beforeSend) => {
        beforeSend.throwIfAborted();
        // The HTTP client can wait on a rate limit or retry a read. Require
        // a live subscription to this project for each physical request.
        const active = await writeTransaction(async (tx) => {
          beforeSend.throwIfAborted();
          const rows = await current(tx, claims, at, log);
          beforeSend.throwIfAborted();
          return rows;
        });
        if (!active.some((item) => item.pin.projectId === projectId))
          throw conflict('Daily checks changed.');
      },
    );
    signal.throwIfAborted();
    for (const { item, project, result } of checked) {
      if (project.id !== item.projectRef) continue;
      if (result.status === 'incompatible') {
        if (result.current.id === item.currentVersion)
          outcomes.set(item.serverId, { status: 'incompatible', summary: null });
        continue;
      }
      const summary = watchSummary(
        { project, current: result.current, update: result.update },
        item.pin,
        result.status,
      );
      if (summary)
        outcomes.set(item.serverId, { status: result.status, summary: JSON.stringify(summary) });
    }
  } catch {
    // No provider payload, private association or HTTP details in logs or storage.
    if (!signal.aborted && !claims.length)
      log.warn('Daily pack checks could not start. Retrying later.');
  }
  if (!claims.length) return;
  await writeTransaction(async (tx) => {
    const fresh = await current(tx, claims, at, log);
    for (const item of fresh) {
      const outcome = signal.aborted ? failed : (outcomes.get(item.serverId) ?? failed);
      await tx.modpackWatch.updateMany({
        where: {
          serverId: item.serverId,
          revision: item.revision,
          checkedAt: at,
          status: 'checking',
        },
        data: outcome,
      });
    }
  });
}

let timer: NodeJS.Timeout | null = null;
let active: Promise<void> | null = null;
let lifetime: AbortController | null = null;

export function startModpackChecks(log: FastifyBaseLogger) {
  if (timer) return;
  const controller = new AbortController();
  lifetime = controller;
  const run = () => {
    if (active || controller.signal.aborted) return;
    active = checkDueModpacks(log, controller.signal)
      .catch(() => {
        if (!controller.signal.aborted)
          log.warn('Daily pack check did not finish. Check database availability.');
      })
      .finally(() => {
        active = null;
      });
  };
  // At most four projects per minute, one of the four shared catalog slots.
  timer = setInterval(run, 15_000);
  timer.unref();
  run();
}

export async function stopModpackChecks() {
  if (timer) clearInterval(timer);
  timer = null;
  lifetime?.abort();
  lifetime = null;
  await active;
}
