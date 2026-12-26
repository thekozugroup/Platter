import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../db.js';

// A spent refresh token is still replay evidence until its own original expiry.
// Prisma emits a single bounded DELETE using the existing expiresAt index.
export async function pruneExpiredSessions(): Promise<number> {
  const { count } = await prisma.session.deleteMany({
    where: { expiresAt: { lte: new Date() } },
    limit: 128,
  });
  return count;
}

let timer: NodeJS.Timeout | null = null;
let active: Promise<number | void> | null = null;

export function startSessionCleanup(logger: Pick<FastifyBaseLogger, 'warn'>): void {
  if (timer) return;
  const run = () => {
    // One batch per minute. Backlogs must not monopolize the SQLite writer.
    if (active) return;
    active = pruneExpiredSessions()
      .catch(() => {
        logger.warn('Could not prune expired sessions. Retrying next minute.');
      })
      .finally(() => {
        active = null;
      });
  };
  timer = setInterval(run, 60_000);
  timer.unref();
  run();
}

export async function stopSessionCleanup(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await active;
}
