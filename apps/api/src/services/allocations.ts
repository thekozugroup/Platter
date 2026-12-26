import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';
import type { Allocation, Node as NodeRow, Prisma } from '@prisma/client';
import {
  LIMITS,
  PlatterError,
  type Blueprint,
  type ServerAllocation,
  type BlueprintPort,
} from '@platter/shared';
import { prisma } from '../db.js';
import { invalidState, isPrismaKnownError, notFound } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { canProbeHostBindings, remoteDaemon } from '../net/host.js';

/**
 * Host port allocation.
 *
 * Two servers being provisioned at the same moment is the case that matters here. The
 * obvious implementation — pick a port that is not in the table, then insert it — has a
 * window between the read and the write in which both provisions choose the same number,
 * and the failure only surfaces later as a container that will not start. So the table's
 * unique constraint on `(nodeId, hostIp, hostPort, protocol)` is the arbiter: we insert
 * optimistically, and a unique violation is a normal, expected outcome that moves us to
 * the next candidate rather than an error.
 *
 * Rows are handed back with `serverId` still null. The caller claims them with a
 * conditional update (see `claimAllocations`), which closes the
 * second race: two provisions can be handed the same recycled free row, and exactly one
 * of them wins the claim.
 */

/**
 * A game port binds on every interface — that is the point of it. A node has no host-IP
 * column, and the schema default matches; the value is written explicitly so the unique key
 * we rely on is never affected by a default changing.
 */
const HOST_IP = '0.0.0.0';

/** Where an admin port lives instead. See `bindLocal` on the blueprint port. */
const LOOPBACK_IP = '127.0.0.1';

/**
 * Which interface one blueprint port binds on this node.
 *
 * A remote RCON client needs a private route to the game. Other private
 * services, including Palworld's REST API, never need a panel connection.
 */
export function bindAddressFor(port: BlueprintPort | undefined, node: NodeRow): string {
  if (!port?.bindLocal) return HOST_IP;
  return port.name === 'rcon' && remoteDaemon(node) ? HOST_IP : LOOPBACK_IP;
}

/** A bind probe that has not answered in this long is treated as "not available". */
const BIND_PROBE_TIMEOUT_MS = 1000;

/**
 * How long a handed-out row is hidden from the free pool.
 *
 * An allocation that has been reserved but not yet claimed is indistinguishable in the
 * table from one that a deleted server left behind — `serverId` is null on both. Without
 * this, a provision that starts while another is mid-flight adopts the row that one is
 * about to claim, and one of the two creates fails for no reason a user can act on.
 *
 * It is a latency hint, not a lock: it lives in this process only, and correctness still
 * rests on the unique constraint plus the caller's conditional claim.
 */
const RESERVATION_TTL_MS = 30_000;
const MAX_RESERVATIONS = 10_000;

type Protocol = 'tcp' | 'udp';

// Object identity distinguishes even two successive reservations with
// identical address, port and label. Rows stay private to the provision.
interface Reservation {
  row?: Allocation;
  expiresAt: number;
}
const reservations = new Map<string, Reservation>();

function pruneReservations(now: number): void {
  for (const [id, lease] of reservations) {
    if (lease.expiresAt <= now) reservations.delete(id);
  }
}

function reserve(id: string) {
  if (reservations.size >= MAX_RESERVATIONS) {
    // Insertion order is sufficient. Never evict a database write in progress.
    for (const [key, lease] of reservations) {
      if (Number.isFinite(lease.expiresAt)) {
        reservations.delete(key);
        break;
      }
    }
    if (reservations.size >= MAX_RESERVATIONS)
      throw new PlatterError('rate_limited', 'Too many port reservations. Try again shortly.', {
        retryable: true,
      });
  }
  const lease: Reservation = { expiresAt: Infinity };
  reservations.set(id, lease);
  return (row: Allocation) => {
    lease.row = row;
    lease.expiresAt = Date.now() + RESERVATION_TTL_MS;
    return row;
  };
}

function owns(row: Allocation): boolean {
  return reservations.get(row.id)?.row === row;
}

// Compare the provisional binding as well as local ownership. A different
// process may have recycled an unowned row since our original read.
export function allocationBinding({
  id,
  nodeId,
  hostIp,
  hostPort,
  protocol,
  portName,
  primary,
}: Allocation) {
  return { id, nodeId, hostIp, hostPort, protocol, portName, primary };
}

function protocolOf(port: BlueprintPort): Protocol {
  return port.protocol === 'udp' ? 'udp' : 'tcp';
}

// One mapping for the server DTO, Network page and actual container.
// Satisfactory and modern Bedrock advertise their listening ports. Keep
// old Bedrock worlds on the original container port until explicitly paired.
export function toServerAllocation(
  row: Allocation,
  blueprint: Blueprint | null,
  rows: readonly Allocation[] = [],
): ServerAllocation {
  const declared = blueprint?.ports.find((port) => port.name === row.portName);
  const bedrock = blueprint?.key === 'minecraft-bedrock';
  const samePort =
    blueprint?.key === 'satisfactory' ||
    (bedrock && rows.some((item) => item.portName === 'signal' && item.protocol === 'tcp'));
  return {
    name: row.portName ?? 'game',
    hostIp: row.hostIp,
    hostPort: row.hostPort,
    containerPort: samePort
      ? row.hostPort
      : (declared?.containerPort ?? (bedrock ? 19132 : row.hostPort)),
    protocol: row.protocol === 'udp' ? 'udp' : 'tcp',
    primary: row.primary,
  };
}

// ---------------------------------------------------------------------------
// Bind probing
// ---------------------------------------------------------------------------

/**
 * Resolves once, and always releases the handle.
 *
 * `settle` is idempotent because a failed probe can produce both an `error` event and a
 * close callback, and the second one must not resolve a promise that already answered.
 */
function probeTcp(hostPort: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = createServer();
    let settled = false;
    const settle = (free: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      server.removeAllListeners();
      // close() on a server that never bound throws ERR_SERVER_NOT_RUNNING.
      server.close(() => undefined);
      resolve(free);
    };

    const guard = setTimeout(() => {
      settle(false);
    }, BIND_PROBE_TIMEOUT_MS);
    guard.unref();

    server.once('error', () => {
      settle(false);
    });
    server.once('listening', () => {
      settle(true);
    });
    // `exclusive` keeps the probe from being satisfied by a handle shared with a cluster
    // primary, which would make an occupied port look free.
    server.listen({ host: HOST_IP, port: hostPort, exclusive: true });
  });
}

function probeUdp(hostPort: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    // `reuseAddr` deliberately off: with it on, the bind succeeds even though something
    // else already holds the port, which is the opposite of what this asks.
    const socket = createSocket({ type: 'udp4', reuseAddr: false });
    let settled = false;
    const settle = (free: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      socket.removeAllListeners();
      try {
        socket.close();
      } catch {
        // Never bound; there is nothing to close.
      }
      resolve(free);
    };

    const guard = setTimeout(() => {
      settle(false);
    }, BIND_PROBE_TIMEOUT_MS);
    guard.unref();

    socket.once('error', () => {
      settle(false);
    });
    socket.bind({ address: HOST_IP, port: hostPort, exclusive: true }, () => {
      settle(true);
    });
  });
}

/**
 * Whether the host will actually let a container bind this port.
 *
 * The database only knows about ports Platter handed out. Anything else on the box — a
 * system service, a container someone started by hand, an SSH tunnel — is invisible to it,
 * and finding out at `docker start` produces an opaque runtime error instead of a sentence
 * about a port being in use.
 */
async function isBindable(hostPort: number, protocol: Protocol): Promise<boolean> {
  return protocol === 'udp' ? probeUdp(hostPort) : probeTcp(hostPort);
}

// ---------------------------------------------------------------------------
// Claiming
// ---------------------------------------------------------------------------

interface ClaimRequest {
  nodeId: string;
  hostIp: string;
  hostPort: number;
  protocol: Protocol;
  portName: string;
  primary: boolean;
  /** A detached row for this exact port that existed before this call began, if any. */
  reusableId: string | undefined;
}

/**
 * Takes one port, or answers null if someone else got there first.
 *
 * Recycling is deliberately limited to rows that were already in the free pool when this
 * call started. A row that appeared *during* the call belongs to a provision that is
 * running right now and has not claimed it yet — it looks identical (`serverId` is null on
 * both) and treating it as free would hand every concurrent create the same port, which
 * they would then fight over at claim time.
 *
 * So the insert is attempted blind, and `P2002` is not an error: it is the constraint
 * telling us that number is spoken for, and the caller moves to the next candidate.
 */
async function claim(request: ClaimRequest): Promise<Allocation | null> {
  if (request.reusableId !== undefined) {
    const existing = await prisma.allocation.findUnique({ where: { id: request.reusableId } });
    // A detached row may have been claimed, renumbered and released
    // between the pool scan and this read. Never take its new number.
    if (
      existing &&
      (existing.nodeId !== request.nodeId ||
        existing.hostPort !== request.hostPort ||
        existing.protocol !== request.protocol)
    )
      return null;
    if (existing && existing.serverId === null) {
      // Two creates can both have listed this detached row as free.
      // Claim it here, before either can change the provisional label.
      if (reservations.has(existing.id)) return null;
      const reserved = reserve(existing.id);
      // Guarded on `serverId: null` so a row claimed while we were deciding is not
      // relabelled out from under the server that now owns it. `hostIp` is rewritten too:
      // a recycled row may predate the blueprint marking this port loopback-only.
      try {
        const updated = await prisma.allocation.updateMany({
          where: { ...allocationBinding(existing), serverId: null },
          data: { hostIp: request.hostIp, portName: request.portName, primary: request.primary },
        });
        if (updated.count === 0) {
          reservations.delete(existing.id);
          return null;
        }
      } catch (error) {
        reservations.delete(existing.id);
        // Moving the row to another interface can collide with a row already there; that
        // number is spoken for either way, so the caller moves on.
        if (isPrismaKnownError(error) && error.code === 'P2002') return null;
        throw error;
      }
      return reserved({
        ...existing,
        hostIp: request.hostIp,
        portName: request.portName,
        primary: request.primary,
      });
    }
    if (existing) return null;
    // The row was deleted since the scan; fall through and insert a fresh one.
  }

  // Reserved before the insert, not after: the id is ours to choose, and a provision whose
  // scan lands between our write and our bookkeeping would otherwise see an unreserved
  // free row and adopt it.
  const id = newId('alc');
  const reserved = reserve(id);
  try {
    return reserved(
      await prisma.allocation.create({
        data: {
          id,
          nodeId: request.nodeId,
          hostIp: request.hostIp,
          hostPort: request.hostPort,
          protocol: request.protocol,
          portName: request.portName,
          primary: request.primary,
          serverId: null,
        },
      }),
    );
  } catch (error) {
    reservations.delete(id);
    // P2002 is the design working: the constraint, not a read, decides who got the port.
    if (isPrismaKnownError(error) && error.code === 'P2002') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Allocation
// ---------------------------------------------------------------------------

function exhausted(node: NodeRow): PlatterError {
  return new PlatterError(
    'no_allocation_available',
    `${node.name} has no free ports left between ${node.portRangeStart} and ${node.portRangeEnd}.`,
  );
}

/**
 * Field-scoped so the create form can highlight the port that is the problem, while the
 * code stays `no_allocation_available` — the client switches on that to offer "pick
 * another port" rather than a generic validation banner.
 */
function portRejected(portName: string, message: string): PlatterError {
  return new PlatterError('no_allocation_available', message, {
    details: { [`ports.${portName}`]: [message] },
  });
}

function unavailable(portName: string, hostPort: number): PlatterError {
  return portRejected(portName, `Port ${hostPort} is already in use on that node.`);
}

/**
 * Reserves one host port per blueprint port.
 *
 * `requested` is the operator's explicit choice, keyed by blueprint port name; anything it
 * does not name is taken from the node's range. An explicit port is honoured even outside
 * that range — the range governs what Platter picks on its own, not what a human is
 * allowed to ask for — but it must still be unprivileged and actually bindable.
 *
 * The returned rows are not yet owned: the caller claims them, and releases them if the
 * rest of the create fails.
 */
export async function allocatePorts(
  nodeId: string,
  requested: Record<string, number>,
  blueprintPorts: readonly BlueprintPort[],
  blueprintKey?: string,
  selected?: NodeRow,
): Promise<Allocation[]> {
  // During placement use the very same node that passed the mount check.
  const node =
    selected?.id === nodeId ? selected : await prisma.node.findUnique({ where: { id: nodeId } });
  if (!node) throw notFound('node');
  if (blueprintPorts.length === 0) return [];

  const now = Date.now();
  pruneReservations(now);

  const rows = await prisma.allocation.findMany({
    where: { nodeId },
    select: { id: true, hostPort: true, protocol: true, serverId: true },
  });

  // Port numbers this provision may not use. Tracked without regard to protocol:
  // tcp/25000 and udp/25000 could legally coexist, but handing one server's number to
  // another server's other protocol makes `docker ps` unreadable and confuses every
  // operator who ever has to debug it.
  const blocked = new Set<number>();
  // Rows genuinely in the free pool — recyclable, because nothing else is mid-claim on them.
  const reusable = new Map<string, string>();
  for (const row of rows) {
    if (row.serverId !== null || reservations.has(row.id)) {
      blocked.add(row.hostPort);
      continue;
    }
    reusable.set(`${row.protocol}/${row.hostPort}`, row.id);
  }

  const primaryName = (blueprintPorts.find((port) => port.primary) ?? blueprintPorts[0])?.name;
  const claimed: Allocation[] = [];

  // Only these declared pairs share a number. Matching container ports
  // alone (e.g. CS2 RCON) must never imply a second published transport.
  const satisfactory = blueprintKey === 'satisfactory';
  const bedrock = blueprintKey === 'minecraft-bedrock';
  const companion = satisfactory
    ? blueprintPorts.find((port) => port.name === 'api')
    : bedrock && blueprintPorts.some((port) => port.name === 'game' && port.protocol === 'udp')
      ? blueprintPorts.find((port) => port.name === 'signal' && port.protocol === 'tcp')
      : undefined;
  if (
    companion &&
    requested.game !== undefined &&
    requested[companion.name] !== undefined &&
    requested.game !== requested[companion.name]
  ) {
    throw portRejected(
      companion.name,
      satisfactory
        ? 'Satisfactory needs the same port for game (UDP) and API (TCP).'
        : 'Bedrock needs the same port for gameplay (UDP) and signaling (TCP).',
    );
  }

  const local = canProbeHostBindings(node);
  try {
    for (const port of blueprintPorts) {
      if (port === companion) continue;
      const pair = port.name === 'game' ? companion : undefined;
      const group = pair ? [port, pair] : [port];
      const explicit = requested[port.name] ?? (pair && requested[pair.name]);
      if (explicit !== undefined && (explicit < LIMITS.minPort || explicit > LIMITS.maxPort)) {
        throw portRejected(
          port.name,
          `Choose a port between ${LIMITS.minPort} and ${LIMITS.maxPort}.`,
        );
      }

      const start = explicit ?? Math.max(LIMITS.minPort, node.portRangeStart);
      const end = explicit ?? Math.min(LIMITS.maxPort, node.portRangeEnd);
      let found = false;
      for (let candidate = start; candidate <= end; candidate += 1) {
        if (blocked.has(candidate) || (satisfactory && pair && candidate === requested.messaging))
          continue;
        if (
          local &&
          !(await Promise.all(group.map((item) => isBindable(candidate, protocolOf(item))))).every(
            Boolean,
          )
        )
          continue;

        const before = claimed.length;
        for (const item of group) {
          const protocol = protocolOf(item);
          const row = await claim({
            nodeId,
            hostIp: bindAddressFor(item, node),
            hostPort: candidate,
            protocol,
            portName: item.name,
            primary: item.name === primaryName,
            reusableId: reusable.get(`${protocol}/${candidate}`),
          });
          if (!row) break;
          claimed.push(row);
        }
        if (claimed.length - before === group.length) {
          blocked.add(candidate);
          found = true;
          break;
        }
        await releaseReservations(claimed.splice(before));
      }
      if (!found) {
        if (explicit !== undefined) throw unavailable(port.name, explicit);
        throw exhausted(node);
      }
    }

    return claimed;
  } catch (error) {
    // Rows reserved before the failure are already unowned, but they still carry this
    // server's port name. Clearing it keeps the free pool from advertising reservations
    // for a server that was never created.
    await releaseReservations(claimed);
    throw error;
  }
}

/** The surrounding capacity transaction must roll back any partial claim. */
export async function claimAllocations(
  tx: Prisma.TransactionClient,
  serverId: string,
  rows: readonly Allocation[],
): Promise<void> {
  if (!rows.length) return;
  if (rows.every(owns)) {
    const claimed = await tx.allocation.updateMany({
      where: { serverId: null, OR: rows.map(allocationBinding) },
      data: { serverId },
    });
    // A long wait for SQLite can outlast a lease. Check again before
    // allowing the transaction to commit.
    // The SQL unique index is per protocol and interface. A concurrent
    // claimant can still have taken the same number for a different server.
    if (
      claimed.count === rows.length &&
      !(await tx.allocation.findFirst({
        where: {
          nodeId: rows[0]!.nodeId,
          hostPort: { in: rows.map((row) => row.hostPort) },
          serverId: { not: serverId },
        },
        select: { id: true },
      })) &&
      rows.every(owns)
    )
      return;
  }
  throw new PlatterError('no_allocation_available', 'The port reservation changed. Try again.', {
    retryable: true,
  });
}

/** Clean up only the exact leases that this caller still owns. */
export async function releaseReservations(rows: readonly Allocation[]): Promise<void> {
  const current = rows.filter(owns);
  if (current.length === 0) return;
  // Do not let pruning recycle a port during cleanup.
  for (const row of current) {
    const lease = reservations.get(row.id);
    if (lease) lease.expiresAt = Infinity;
  }
  try {
    await prisma.allocation.updateMany({
      where: { serverId: null, OR: current.map(allocationBinding) },
      data: { portName: null, primary: false },
    });
  } finally {
    for (const row of current) if (owns(row)) reservations.delete(row.id);
  }
}

/**
 * Returns a deleted server's ports to the free pool.
 *
 * The rows are detached rather than deleted, as the schema intends: the port keeps its
 * identity on the node, and reuse becomes an explicit, visible act instead of a new row
 * that happens to carry the same number.
 */
export async function releasePorts(serverId: string): Promise<number> {
  const rows = await prisma.allocation.findMany({ where: { serverId }, select: { id: true } });
  const leases = rows.map(({ id }) => ({ id, lease: reservations.get(id) }));
  const result = await prisma.allocation.updateMany({
    where: { serverId },
    data: { serverId: null, portName: null, primary: false },
  });
  // A released port is free now, not in thirty seconds: an operator who deletes a server
  // to free up 25565 and immediately recreates it expects that number back.
  for (const { id, lease } of leases)
    if (lease && reservations.get(id) === lease) reservations.delete(id);
  return result.count;
}

/**
 * Re-binds a server's allocations whose interface no longer matches its blueprint.
 *
 * Called on the path that builds a container, so a server provisioned before a port was
 * marked `bindLocal` is corrected the next time it starts rather than needing a migration
 * — and so the row stays the single truth about where the port actually is, which is what
 * every reader (the container spec, the RCON dialer, the port table) goes on.
 *
 * A collision or a changed owner must block launch. Reusing a stale or
 * wildcard binding here could publish an administration port to the LAN.
 */
export async function reconcileBindAddresses(
  node: NodeRow,
  blueprintPorts: readonly BlueprintPort[],
  allocations: readonly Allocation[],
): Promise<Allocation[]> {
  const declared = new Map(blueprintPorts.map((port) => [port.name, port]));
  const reconciled: Allocation[] = [];

  for (const row of allocations) {
    const wanted = bindAddressFor(
      row.portName === null ? undefined : declared.get(row.portName),
      node,
    );
    if (row.hostIp === wanted) {
      reconciled.push(row);
      continue;
    }
    try {
      reconciled.push(
        await prisma.allocation.update({
          where: { ...allocationBinding(row), serverId: row.serverId },
          data: { hostIp: wanted },
        }),
      );
    } catch (error) {
      if (isPrismaKnownError(error)) {
        if (error.code === 'P2002')
          throw invalidState(
            `Cannot bind ${row.portName ?? 'the service'} to ${wanted} on port ${row.hostPort}. Choose another port in Network before starting the server.`,
          );
        if (error.code === 'P2025')
          throw invalidState(
            'The port allocation changed. Refresh Network and check the ports before starting.',
          );
      }
      throw error;
    }
  }
  return reconciled;
}

/** Every allocation on a node, free and owned, in port order. */
export async function listAllocations(nodeId: string): Promise<Allocation[]> {
  return prisma.allocation.findMany({
    where: { nodeId },
    orderBy: [{ hostPort: 'asc' }, { protocol: 'asc' }],
  });
}
