import { isIP } from 'node:net';
import type { Allocation, Node as NodeRow, Server as ServerRow } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { LIMITS, PlatterError, type Blueprint, type ServerAllocation } from '@platter/shared';
import { prisma, writeTransaction } from '../db.js';
import { allocationBinding, toServerAllocation } from './allocations.js';
import { badRequest, invalidState, isPrismaKnownError, notFound } from '../lib/errors.js';
import { canProbeHostBindings, panelOnlyAddress } from '../net/host.js';
import { assignHostnames, hostnameFor, isValidHostnameChain } from '../net/hostname.js';
import { isAdvertised, isMdnsAvailable, registerServer, unregisterServer } from '../net/mdns.js';
import { probeAddress, isPortFree, type ProbeResult } from '../net/probe.js';
import {
  DEFAULT_ZONE,
  buildZoneFile,
  connectString,
  fqdn,
  isMdnsEligible,
  isValidZoneName,
  type SrvRecordInput,
  type ZoneARecord,
  type ZoneSrvRecord,
} from '../net/zone.js';
import { getBlueprint } from './blueprints.js';

/**
 * Friendly addressing: turns a server row into something a player can type.
 *
 * `mdns.ts` and `zone.ts` are pure — no database, no I/O — so this file is the only place
 * that has to reconcile "what does the database say" with "what is actually being
 * advertised right now" (mDNS is per-process, in-memory state; see its own header).
 *
 * The Minecraft Java client's SRV convention is the only one standardised enough to
 * publish automatically. Every other blueprint still gets a working hostname — the A
 * record is unconditional — it just needs its port typed alongside it.
 */

const ZONE_SETTING_KEY = 'network.zone';
const PUBLIC_IP_SETTING_KEY = 'network.publicIp';

/** The only blueprint whose client performs the `_minecraft._tcp.<host>` SRV lookup. */
function wantsMinecraftSrv(blueprintKey: string): boolean {
  return blueprintKey === 'minecraft-java';
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

interface NetworkContext {
  server: ServerRow;
  node: NodeRow;
  allocations: Allocation[];
}

async function loadContext(serverId: string): Promise<NetworkContext> {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { node: true, allocations: true },
  });
  if (!server) throw notFound('server');
  return { server, node: server.node, allocations: server.allocations };
}

/** A server whose blueprint file was removed still has an address worth showing. */
async function findBlueprint(key: string): Promise<Blueprint | null> {
  try {
    return getBlueprint(key);
  } catch (error) {
    if (error instanceof PlatterError && error.code === 'not_found') return null;
    throw error;
  }
}

function primaryAllocation<T extends { primary: boolean }>(
  allocations: readonly T[],
): T | undefined {
  return allocations.find((allocation) => allocation.primary) ?? allocations[0];
}

/** Allocations always bind `0.0.0.0`; the node's declared public address stands in for
 * "the address anything outside this host actually dials". Mirrors `services/players.ts`. */
function hostFor(node: NodeRow, hostIp: string): string {
  return hostIp === '0.0.0.0' || hostIp === '::' || hostIp.length === 0 ? node.publicHost : hostIp;
}

function toWireAllocations(
  rows: readonly Allocation[],
  blueprint: Blueprint | null,
): ServerAllocation[] {
  return rows
    .map((row) => toServerAllocation(row, blueprint))
    .sort(
      (left, right) =>
        Number(right.primary) - Number(left.primary) || left.hostPort - right.hostPort,
    );
}

async function resolveHostname(serverId: string): Promise<string> {
  const siblings = await prisma.server.findMany({ select: { id: true, name: true } });
  return hostnameFor(serverId, siblings);
}

// ---------------------------------------------------------------------------
// Zone settings
// ---------------------------------------------------------------------------

export interface NetworkZoneSettings {
  zone: string;
  /** The router's WAN IP for the wildcard A record. Null when nobody has told Platter —
   * it has no way to detect this itself from behind NAT. */
  publicIp: string | null;
}

async function readSetting(key: string): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value ?? null;
}

export async function getZoneSettings(): Promise<NetworkZoneSettings> {
  const [storedZone, publicIp] = await Promise.all([
    readSetting(ZONE_SETTING_KEY),
    readSetting(PUBLIC_IP_SETTING_KEY),
  ]);
  // A zone value that no longer validates (hand-edited database, a future stricter rule)
  // degrades to the default rather than propagating an invalid domain any further.
  const zone = storedZone && isValidZoneName(storedZone) ? storedZone : DEFAULT_ZONE;
  return { zone, publicIp };
}

export interface UpdateZoneInput {
  zone?: string;
  /** `null` clears the override and goes back to "unknown, show a placeholder". */
  publicIp?: string | null;
}

export async function updateZoneSettings(input: UpdateZoneInput): Promise<NetworkZoneSettings> {
  if (input.zone !== undefined) {
    const zone = input.zone.trim().toLowerCase();
    if (!isValidZoneName(zone)) {
      throw badRequest('That is not a valid domain.', {
        zone: ['Use a domain like games.example.com, or the default platter.local.'],
      });
    }
    await prisma.setting.upsert({
      where: { key: ZONE_SETTING_KEY },
      create: { key: ZONE_SETTING_KEY, value: zone },
      update: { value: zone },
    });
  }

  if (input.publicIp !== undefined) {
    if (input.publicIp === null) {
      await prisma.setting.deleteMany({ where: { key: PUBLIC_IP_SETTING_KEY } });
    } else {
      const ip = input.publicIp.trim();
      if (isIP(ip) === 0) {
        throw badRequest('That is not a valid IP address.', {
          publicIp: [
            'Use a plain IPv4 or IPv6 address — your router usually shows this on its status page.',
          ],
        });
      }
      await prisma.setting.upsert({
        where: { key: PUBLIC_IP_SETTING_KEY },
        create: { key: PUBLIC_IP_SETTING_KEY, value: ip },
        update: { value: ip },
      });
    }
  }

  return getZoneSettings();
}

export interface ZoneRecordsResult extends NetworkZoneSettings {
  wildcardA: ZoneARecord;
  srvRecords: ZoneSrvRecord[];
  zoneFileText: string;
}

/** Every record an operator needs to point a real domain at this Platter install. */
export async function getZoneRecords(): Promise<ZoneRecordsResult> {
  const { zone, publicIp } = await getZoneSettings();

  const candidates = await prisma.server.findMany({
    select: {
      id: true,
      name: true,
      blueprintKey: true,
      allocations: { where: { primary: true }, select: { hostPort: true } },
    },
  });
  const hostnames = assignHostnames(candidates);

  const srvInputs: SrvRecordInput[] = [];
  for (const candidate of candidates) {
    if (!wantsMinecraftSrv(candidate.blueprintKey)) continue;
    const label = hostnames.get(candidate.id);
    const port = candidate.allocations[0]?.hostPort;
    if (label !== undefined && port !== undefined) srvInputs.push({ label, port });
  }

  const zoneFile = buildZoneFile({ zone, target: publicIp, servers: srvInputs });
  return {
    zone,
    publicIp,
    wildcardA: zoneFile.wildcardA,
    srvRecords: zoneFile.srvRecords,
    zoneFileText: zoneFile.text,
  };
}

// ---------------------------------------------------------------------------
// Per-server address
// ---------------------------------------------------------------------------

export interface ServerSrvInfo {
  service: string;
  protocol: 'tcp' | 'udp';
  target: string;
  port: number;
}

export interface ServerNetworkAddress {
  serverId: string;
  /** Bare label, e.g. `survival` — no zone suffix. */
  hostname: string;
  zone: string;
  /** `survival.platter.local` — no trailing dot, no port. */
  fqdn: string;
  ip: string;
  port: number;
  protocol: 'tcp' | 'udp';
  /** Whether this process is actually advertising the hostname over mDNS right now. */
  mdnsAvailable: boolean;
  srv: ServerSrvInfo | null;
  connectString: string;
  allocations: ServerAllocation[];
}

/**
 * Whether a server's hostname is actually usable right now, and whether an SRV record
 * covers its port. Shared by the single-server view and the batch resolver below so the two
 * can never disagree about which address a player should be shown.
 *
 * A custom (non-`.local`) zone is the operator's own DNS, which Platter cannot verify from
 * here — once they have configured one, the hostname is presented as live, the same trust
 * the rendered zone file already asks of them.
 */
function addressFacts(
  serverId: string,
  blueprintKey: string,
  address: string,
  zone: string,
): { hostnameResolves: boolean; srvCoversPort: boolean } {
  const mdnsEligible = isMdnsEligible(zone);
  const resolves =
    isValidHostnameChain(address) &&
    (mdnsEligible ? isMdnsAvailable() && isAdvertised(serverId) : true);
  return { hostnameResolves: resolves, srvCoversPort: wantsMinecraftSrv(blueprintKey) && resolves };
}

/** Enough of a server row to say what a player types at it. */
export interface AddressableServer {
  id: string;
  blueprintKey: string;
  /** The node's declared public address — the numeric fallback, never an allocation's bind IP. */
  publicHost: string;
  allocations: readonly { hostPort: number; primary: boolean }[];
}

/**
 * Connect strings for a page of servers, resolved in one pass.
 *
 * The list and card views need the same string the network tab shows, and computing it per
 * server would be a zone lookup and a full hostname assignment each. Both are hoisted here:
 * the zone is two `Setting` reads, and hostnames can only be assigned by looking at every
 * server at once (see `net/hostname.ts`), so doing it once per request is also the only
 * correct way to do it.
 *
 * A server with no allocation yet is simply absent from the map — it has no address to give.
 */
export async function resolveConnectStrings(
  servers: readonly AddressableServer[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (servers.length === 0) return resolved;

  const [{ zone }, siblings] = await Promise.all([
    getZoneSettings(),
    prisma.server.findMany({ select: { id: true, name: true } }),
  ]);
  const hostnames = assignHostnames(siblings);

  for (const server of servers) {
    const primary = primaryAllocation(server.allocations);
    if (!primary) continue;
    const label = hostnames.get(server.id);
    const address = label === undefined ? '' : fqdn(label, zone);
    const facts = addressFacts(server.id, server.blueprintKey, address, zone);
    resolved.set(
      server.id,
      connectString({
        hostname: address,
        ip: server.publicHost,
        port: primary.hostPort,
        ...facts,
      }),
    );
  }
  return resolved;
}

export async function getServerAddress(serverId: string): Promise<ServerNetworkAddress> {
  const { server, node, allocations } = await loadContext(serverId);
  const primary = primaryAllocation(allocations);
  if (!primary) throw invalidState('This server has no allocated ports yet.');

  const [{ zone }, hostname, blueprint] = await Promise.all([
    getZoneSettings(),
    resolveHostname(serverId),
    findBlueprint(server.blueprintKey),
  ]);

  const address = fqdn(hostname, zone);
  if (!isValidHostnameChain(address)) {
    // Should be unreachable — every piece that built `address` is already validated — but
    // an address a client cannot use must never reach the wire pretending otherwise.
    throw invalidState('This server does not have a usable address yet.');
  }

  const { hostnameResolves, srvCoversPort } = addressFacts(
    serverId,
    server.blueprintKey,
    address,
    zone,
  );
  const mdnsAvailable = isMdnsEligible(zone) && isMdnsAvailable() && isAdvertised(serverId);
  const minecraftSrv = srvCoversPort;

  const protocol: 'tcp' | 'udp' = primary.protocol === 'udp' ? 'udp' : 'tcp';
  const srv: ServerSrvInfo | null = minecraftSrv
    ? { service: '_minecraft', protocol: 'tcp', target: address, port: primary.hostPort }
    : null;

  return {
    serverId,
    hostname,
    zone,
    fqdn: address,
    ip: node.publicHost,
    port: primary.hostPort,
    protocol,
    mdnsAvailable,
    srv,
    connectString: connectString({
      hostname: address,
      ip: node.publicHost,
      port: primary.hostPort,
      hostnameResolves,
      srvCoversPort,
    }),
    allocations: toWireAllocations(allocations, blueprint),
  };
}

/**
 * Publishes a server's `.local` name, called by the lifecycle when it reaches `running`.
 *
 * Never throws and never rejects. Discovery is a convenience layered on top of a
 * host:port address that already works, so a responder that cannot bind — or a server row
 * that vanished mid-boot — must not be able to fail a start. Everything it needs (the
 * hostname, the zone, the primary port) is resolved here rather than in the lifecycle so
 * `net/mdns.ts` stays a pure record registry with no database of its own.
 */
export async function advertiseServer(serverId: string, logger?: FastifyBaseLogger): Promise<void> {
  try {
    const { zone } = await getZoneSettings();
    if (!isMdnsEligible(zone)) return;

    const { server, allocations } = await loadContext(serverId);
    const primary = primaryAllocation(allocations);
    if (!primary) return;

    const hostname = fqdn(await resolveHostname(serverId), zone);
    if (!isValidHostnameChain(hostname)) return;

    registerServer(
      {
        serverId,
        hostname,
        port: primary.hostPort,
        minecraftSrv: wantsMinecraftSrv(server.blueprintKey),
      },
      logger,
    );
  } catch (error) {
    logger?.warn({ err: error, serverId }, 'could not advertise a server over mDNS');
  }
}

/** Drops the advertisement when a server stops or is deleted. Safe to call for a server
 * that was never advertised. */
export function withdrawServer(serverId: string, logger?: FastifyBaseLogger): void {
  unregisterServer(serverId, logger);
}

export async function listServerAllocations(serverId: string): Promise<ServerAllocation[]> {
  const { server, allocations } = await loadContext(serverId);
  const blueprint = await findBlueprint(server.blueprintKey);
  return toWireAllocations(allocations, blueprint);
}

// ---------------------------------------------------------------------------
// Manual port change
// ---------------------------------------------------------------------------

export interface ChangePortResult {
  allocation: ServerAllocation;
  pairedAllocation?: ServerAllocation;
  /** The container already exists with the old mapping baked in — Docker port bindings
   * are fixed at creation, so this only takes effect the next time the server starts. */
  requiresRestart: boolean;
}

function portConflict(hostPort: number, node: NodeRow): PlatterError {
  return new PlatterError(
    'no_allocation_available',
    `Port ${hostPort} is already in use on ${node.name}.`,
    {
      details: { hostPort: [`Port ${hostPort} is already in use on ${node.name}.`] },
    },
  );
}

export async function changeServerPort(
  serverId: string,
  portName: string,
  hostPort: number,
): Promise<ChangePortResult> {
  if (hostPort < LIMITS.minPort || hostPort > LIMITS.maxPort) {
    throw badRequest(`Choose a port between ${LIMITS.minPort} and ${LIMITS.maxPort}.`, {
      hostPort: [`Must be between ${LIMITS.minPort} and ${LIMITS.maxPort}.`],
    });
  }

  const { server, node, allocations } = await loadContext(serverId);
  const target = allocations.find((allocation) => allocation.portName === portName);
  if (!target) throw notFound('port');

  const blueprint = await findBlueprint(server.blueprintKey);
  const satisfactory = server.blueprintKey === 'satisfactory';
  const moving = [target];
  if (satisfactory && (portName === 'game' || portName === 'api')) {
    const other = allocations.find(
      (row) => row.portName === (portName === 'game' ? 'api' : 'game'),
    );
    if (!other || other.protocol === target.protocol || other.hostIp !== target.hostIp)
      throw invalidState('Check the Satisfactory game and API bindings on this node.');
    moving.push(other);
  }

  const result = (changed: boolean): ChangePortResult => ({
    allocation: toServerAllocation({ ...target, hostPort }, blueprint),
    ...(moving[1] && {
      pairedAllocation: toServerAllocation({ ...moving[1], hostPort }, blueprint),
    }),
    requiresRestart: changed && !satisfactory && server.containerId !== null,
  });
  if (moving.every((row) => row.hostPort === hostPort)) return result(false);

  const move = async () => {
    if (canProbeHostBindings(node)) {
      for (const row of moving) {
        if (!(await isPortFree(hostPort, row.protocol === 'udp' ? 'udp' : 'tcp')))
          throw portConflict(hostPort, node);
      }
    }
    try {
      await writeTransaction(async (tx) => {
        const existing = await tx.allocation.findMany({
          where: { nodeId: node.id, hostPort, id: { notIn: moving.map((row) => row.id) } },
        });
        // A server may already use the other protocol for an unrelated
        // purpose, but Satisfactory messaging must keep a separate number.
        if (
          existing.some((row) =>
            row.serverId === null
              ? row.portName !== null // Another provision has reserved this number.
              : satisfactory || row.serverId !== serverId || row.protocol === target.protocol,
          )
        )
          throw portConflict(hostPort, node);

        for (const row of moving) {
          const where = { ...allocationBinding(row), serverId };
          const recycled = existing.find(
            (item) =>
              item.serverId === null &&
              item.protocol === row.protocol &&
              item.hostIp === row.hostIp,
          );
          if (recycled) {
            // Reuse a free row without overwriting a provision in progress.
            await tx.allocation.update({
              where,
              data: { serverId: null, portName: null, primary: false },
            });
            await tx.allocation.update({
              where: { ...allocationBinding(recycled), serverId: null },
              data: { serverId, portName: row.portName, primary: row.primary },
            });
          } else {
            await tx.allocation.update({ where, data: { hostPort } });
          }
        }
      });
    } catch (error) {
      if (isPrismaKnownError(error) && error.code === 'P2002') throw portConflict(hostPort, node);
      if (isPrismaKnownError(error) && error.code === 'P2025') {
        throw new PlatterError(
          'no_allocation_available',
          'The port bindings changed. Refresh Network and try again.',
          { retryable: true },
        );
      }
      throw error;
    }
    return result(true);
  };

  if (!satisfactory) return move();
  // Avoid a static cycle: lifecycle also calls network on startup. Never free
  // a live game's old address or apply a stale edit after a queued restart.
  const { withStoppedServer } = await import('./lifecycle.js');
  return withStoppedServer(serverId, move, 'ports');
}

// ---------------------------------------------------------------------------
// Reachability
// ---------------------------------------------------------------------------

export async function checkServerReachability(
  serverId: string,
  portName?: string,
): Promise<ProbeResult> {
  const { node, allocations } = await loadContext(serverId);
  const target = portName
    ? allocations.find((allocation) => allocation.portName === portName)
    : primaryAllocation(allocations);
  if (!target) throw notFound('port');

  const host = hostFor(node, target.hostIp);
  const protocol = target.protocol === 'udp' ? 'udp' : 'tcp';
  if (panelOnlyAddress(node, host)) {
    return {
      host,
      port: target.hostPort,
      protocol,
      listening: null,
      connected: false,
      reachability: 'unknown',
      detail:
        'This address points back to Platter. Check the port from the machine running the game.',
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
    };
  }
  return probeAddress({
    host,
    port: target.hostPort,
    protocol,
    isLocalNode: canProbeHostBindings(node),
  });
}
