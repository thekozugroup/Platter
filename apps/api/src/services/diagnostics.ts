import type { FastifyBaseLogger } from 'fastify';
import { PlatterError, type ServerDiagnostics } from '@platter/shared';
import { writeTransaction } from '../db.js';
import { conflict, forbidden, unauthenticated } from '../lib/errors.js';
import { workerPool } from '../lib/worker-pool.js';
import type { ContainerState, DriverLogLine } from '../orchestration/driver.js';
import { getDriver } from '../orchestration/registry.js';
import { assertScope, liveActor, type AuthContext, type ServerRecord } from '../plugins/auth.js';
import { analyzeLogs } from './log-analysis.js';
import { serverPermissionsFor } from './servers.js';

const LIMIT = 500;
const samples = workerPool(4, 8, 'Too many console checks are in progress.');
const changed = () => conflict('The server changed during the log check. Check again.');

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
  await writeTransaction(async (tx) => {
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
  });
  signal.throwIfAborted();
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
  const lines: DriverLogLine[] = [];
  let seen = 0;
  let partial = false;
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
      if (row.timestamp > since) lines.push(row);
      // The decoder keeps milliseconds. The boundary millisecond could
      // include part of a previous run when Docker provides nanoseconds.
      else if (!(row.timestamp < since)) partial = true;
      if (++seen >= LIMIT) {
        partial = true;
        break;
      }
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
  const signal = AbortSignal.any([client, AbortSignal.timeout(8_000)]);
  let sample: Sample;
  try {
    sample = await samples(() => checkSample(server, signal), signal);
  } catch (error) {
    if (error instanceof PlatterError && ['conflict', 'rate_limited'].includes(error.code))
      throw error;
    // Runtime and worker failures can include host paths and log text.
    sample = noLines('unavailable');
  }
  await assertConsoleSnapshot(server, auth, log, client);
  return { serverId: server.id, checkedAt: new Date().toISOString(), ...sample };
}
