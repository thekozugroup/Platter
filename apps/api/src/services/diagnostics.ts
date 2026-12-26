import type { FastifyBaseLogger } from 'fastify';
import { PlatterError, type ServerDiagnostics } from '@platter/shared';
import { writeTransaction } from '../db.js';
import { conflict, forbidden, unauthenticated } from '../lib/errors.js';
import { workerPool } from '../lib/worker-pool.js';
import type { ContainerState } from '../orchestration/driver.js';
import { getDriver } from '../orchestration/registry.js';
import { assertScope, liveActor, type AuthContext, type ServerRecord } from '../plugins/auth.js';
import { LogTail } from './log-tail.js';
import { analyzeLogs } from './log-analysis.js';
import { serverPermissionsFor } from './servers.js';

const LIMIT = 500;
const DEADLINE_MS = 8000;
const samples = workerPool(4, 8, 'Too many console checks are in progress.');
// Optional diagnostics must not use all the slots needed for console
// history when shared storage stalls. Do not queue a second backlog.
const resourceReads = workerPool(2, 0, 'Resource readings are busy.');
const changed = () => conflict('The server changed during the log check. Check again.');

// Limit Docker history and diagnostic snapshots together across REST and
// MCP. The caller can stop waiting immediately. Shared storage scans can
// finish later and keep their slot until the underlying work settles.
export async function withConsoleRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
  options?: { resources?: boolean },
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const work = options?.resources ? () => resourceReads(read, signal) : read;
    void samples(work, signal)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Recheck the active credential, scope, grant and server together. Neither a
 * slow Docker request nor a pending classifier holds a database lock. */
export async function assertConsoleSnapshot(
  server: ServerRecord,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!auth) throw unauthenticated();
  const canView = await writeTransaction(async (tx) => {
    const actor = await liveActor(tx, auth);
    assertScope(actor, 'console.read');
    const current = await tx.server.findUnique({
      where: { id: server.id },
      select: {
        id: true,
        ownerId: true,
        nodeId: true,
        blueprintKey: true,
        suspended: true,
        containerId: true,
        startedAt: true,
      },
    });
    if (!current) throw changed();
    const permissions = await serverPermissionsFor(current, actor.user, log, tx);
    if (!permissions?.has('console.read')) throw forbidden('You can no longer read this console.');
    if (
      server.ownerId !== current.ownerId ||
      server.nodeId !== current.nodeId ||
      server.blueprintKey !== current.blueprintKey ||
      server.suspended !== current.suspended ||
      server.containerId !== current.containerId ||
      server.startedAt?.getTime() !== current.startedAt?.getTime()
    )
      throw changed();
    return permissions.has('server.view') && (!actor.scopes || actor.scopes.has('server.view'));
  });
  signal.throwIfAborted();
  return canView;
}

function validTime(value: string | null) {
  if (value === null || !(Date.parse(value) > 0)) return null;
  return new Date(value).toISOString();
}

function describeContainer(state: ContainerState): NonNullable<ServerDiagnostics['container']> {
  const exited = !state.running && state.state !== 'created';
  return {
    running: state.running,
    startedAt: validTime(state.startedAt),
    finishedAt: exited ? validTime(state.finishedAt) : null,
    exitCode: exited ? state.exitCode : null,
    oomKilled: exited && state.oomKilled,
  };
}

type Sample = Omit<ServerDiagnostics, 'serverId' | 'checkedAt'>;
function noLines(state: Sample['state'], container: Sample['container'] = null): Sample {
  return { state, container, findings: [], linesRead: 0, partial: false };
}

async function checkSample(server: ServerRecord, signal: AbortSignal): Promise<Sample> {
  const driver = await getDriver(server.nodeId);
  signal.throwIfAborted();
  const before = await driver.inspect(server.id, signal);
  signal.throwIfAborted();
  if (!before.exists) return noLines('no_container');
  if (!before.id || (server.containerId && before.id !== server.containerId)) throw changed();
  const container = describeContainer(before);
  if (!container.startedAt)
    return noLines(before.state === 'created' ? 'empty' : 'unavailable', container);

  // Docker rounds 'since' down to a whole second. Check each line against
  // the exact start before admitting it to the worker. A run may be over
  // already (the case in which this check is most useful).
  const since = new Date(container.startedAt);
  const tail = new LogTail(LIMIT, DEADLINE_MS);
  let failed = false;
  try {
    for await (const row of driver.streamLogs(server.id, {
      tail: LIMIT,
      since,
      follow: false,
      signal,
    })) {
      signal.throwIfAborted();
      if (row.boot && (row.boot.id !== before.id || row.boot.startedAt !== before.startedAt))
        throw changed();
      if (!tail.push(row)) break;
    }
  } catch (error) {
    if (error instanceof PlatterError && error.code === 'conflict') throw error;
    failed = true;
  }
  signal.throwIfAborted();
  const after = await driver.inspect(server.id, signal);
  if (
    !after.exists ||
    after.id !== before.id ||
    after.startedAt !== before.startedAt ||
    after.finishedAt !== before.finishedAt ||
    after.running !== before.running ||
    after.restarting !== before.restarting ||
    after.exitCode !== before.exitCode ||
    after.oomKilled !== before.oomKilled
  )
    throw changed();
  signal.throwIfAborted();
  if (failed) return noLines('unavailable', container);
  let partial = tail.full || tail.limited;
  const lines = tail.lines().filter((row) => {
    // The decoder keeps milliseconds. Docker may include part of the
    // previous run within the same millisecond.
    if (row.timestamp > since) return true;
    if (!(row.timestamp < since)) partial = true;
    return false;
  });
  if (!lines.length && !partial) return noLines('empty', container);
  const { findings, skipped } = await analyzeLogs(server.blueprintKey, lines, signal);
  return {
    state: 'available',
    container,
    linesRead: lines.length - skipped,
    partial: partial || skipped > 0,
    findings: findings.map(({ line, ...finding }) => {
      const { timestamp, stream } = lines[line]!;
      return { ...finding, timestamp: timestamp.toISOString(), stream };
    }),
  };
}

export async function getServerDiagnostics(
  server: ServerRecord,
  auth: AuthContext | null,
  log: FastifyBaseLogger,
  client: AbortSignal,
): Promise<ServerDiagnostics> {
  const signal = AbortSignal.any([client, AbortSignal.timeout(DEADLINE_MS)]);
  let sample: Sample;
  try {
    sample = await withConsoleRead(signal, () => checkSample(server, signal));
  } catch (error) {
    if (error instanceof PlatterError && ['conflict', 'rate_limited'].includes(error.code))
      throw error;
    // Runtime and worker failures can include host paths and log text.
    sample = noLines('unavailable');
  }
  await assertConsoleSnapshot(server, auth, log, client);
  return { serverId: server.id, checkedAt: new Date().toISOString(), ...sample };
}
