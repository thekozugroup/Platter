import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PlatterError } from '@platter/shared';
import { workerPool } from './lib/worker-pool.js';
import type { FastifyBaseLogger } from 'fastify';
import { config, isProduction } from './config.js';

/**
 * Warnings and errors are emitted as events rather than printed by Prisma itself, so they
 * land in the same structured stream as everything else instead of interleaving raw text
 * with the JSON log.
 */
function createClient(): PrismaClient<{
  log: [{ emit: 'event'; level: 'warn' }, { emit: 'event'; level: 'error' }];
}> {
  return new PrismaClient({
    log: [
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ],
  });
}

type DatabaseClient = ReturnType<typeof createClient>;

/**
 * `tsx watch` re-imports this module on every edit. Without the global cache each reload
 * would open a fresh connection pool and leak the previous one until the process dies.
 */
const globalCache = globalThis as typeof globalThis & { __platterPrisma?: DatabaseClient };

export const prisma: DatabaseClient = globalCache.__platterPrisma ?? createClient();

if (!isProduction) globalCache.__platterPrisma = prisma;

// Prisma's SQLite interactive transactions begin with an immediate
// write lock, even for read-only callbacks. Starting many at once can
// exhaust the connection pool while the first is trying to commit.
// Hold the queue in this process. SQLite still arbitrates across processes.
const busy = 'The database is busy. Try again shortly.';
const writers = workerPool(1, 64, busy);

export async function writeTransaction<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const wait = AbortSignal.timeout(2_000);
  let release: () => void;
  try {
    const slot = writers.acquire(wait);
    release = typeof slot === 'function' ? slot : await slot;
  } catch (error) {
    if (wait.aborted) throw new PlatterError('service_unavailable', busy, { retryable: true });
    throw error;
  }
  try {
    // Bound admission only. Never abandon, replay or infer the result of
    // an operation that has entered the database.
    return await prisma.$transaction(work);
  } finally {
    release();
  }
}

let loggingAttached = false;

/** Called once from `buildApp`, after the Fastify logger exists. */
export function attachDatabaseLogging(logger: FastifyBaseLogger): void {
  if (loggingAttached) return;
  loggingAttached = true;

  prisma.$on('warn', (event) => {
    logger.warn({ target: event.target }, event.message);
  });
  prisma.$on('error', (event) => {
    logger.error({ target: event.target }, event.message);
  });
}

/**
 * SQLite will not create the directory holding its database file, and neither will the
 * backup writer. Doing it here means `docker run` with an empty volume just works.
 */
async function ensureStorageDirectories(): Promise<void> {
  const directories = new Set([config.dataDir, config.serversDir, config.backupDir]);

  const fileUrl = /^file:(.+)$/.exec(config.databaseUrl);
  if (fileUrl?.[1]) {
    // Prisma resolves relative SQLite paths against the schema directory, not cwd.
    const schemaDir = path.join(process.cwd(), 'prisma');
    directories.add(path.dirname(path.resolve(schemaDir, fileUrl[1])));
  }

  for (const directory of directories) {
    await mkdir(directory, { recursive: true });
  }
}

export async function connectDatabase(): Promise<void> {
  await ensureStorageDirectories();
  await prisma.$connect();
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
}
