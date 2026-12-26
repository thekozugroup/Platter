import { PlatterError, type ModpackUpdateSummary, type ModpackVersion } from '@platter/shared';
import { Deferred } from '../lib/async.js';
import { conflict } from '../lib/errors.js';
import { inspectModpack, type PackSelection } from '../mods/modpack-catalog.js';

// One page of servers can share a recent public result. Checking a server
// again is an explicit refresh. Never keep the full history or HTTP bodies.
const PAGE = 24;
const TTL_MS = 10_000;
const LIMIT = 64;
type Recent = {
  servers: Set<string>;
  expires: number;
  summary: ModpackUpdateSummary;
};
type Pending = {
  ref: string;
  servers: Set<string>;
  stop: AbortController;
  readers: number;
  admitted: number;
  result: Promise<ModpackUpdateSummary>;
};
const recent = new Map<string, Recent>();
const pending = new Map<string, Pending>();

export function invalidatePackSummaries(ref: string, projectId: string) {
  for (const [key, hit] of recent) {
    if (hit.summary.project.id === projectId) recent.delete(key);
  }
  // Other servers can finish their own checks. Detached work cannot
  // populate the cache or replace the next check of this project.
  for (const [key, job] of pending) {
    if (job.ref === ref || job.ref === projectId) pending.delete(key);
  }
}

async function load(pack: PackSelection, signal: AbortSignal): Promise<ModpackUpdateSummary> {
  const { project, versions, current, update } = await inspectModpack(pack, signal);
  // A known release belongs to its own compatible set. Empty choices
  // mean that the saved runtime and the published release disagree.
  if (current && versions.length === 0) {
    throw conflict(
      'The pinned release does not match this Minecraft version or loader. Review the pack in Mods.',
    );
  }
  const label = (release: ModpackVersion | null) =>
    release && { id: release.id, versionNumber: release.versionNumber };
  return {
    project: { id: project.id, title: project.title },
    current: label(current),
    update: label(update),
  };
}

function start(key: string, pack: PackSelection): Pending {
  // inspectModpack applies the shared catalog pool and deadline.
  const stop = new AbortController();
  const servers = new Set<string>();
  const job: Pending = {
    ref: pack.projectRef,
    servers,
    stop,
    readers: 0,
    admitted: 0,
    result: load(pack, stop.signal)
      .then((summary) => {
        if (pending.get(key) === job && summary.current && servers.size < PAGE) {
          if (recent.size >= LIMIT) {
            const oldest = recent.keys().next();
            if (!oldest.done) recent.delete(oldest.value);
          }
          recent.set(key, { summary, servers, expires: performance.now() + TTL_MS });
        }
        return summary;
      })
      .finally(() => {
        if (pending.get(key) === job) pending.delete(key);
      }),
  };
  pending.set(key, job);
  return job;
}

export async function packSummary(
  serverId: string,
  pack: PackSelection,
  signal: AbortSignal,
): Promise<ModpackUpdateSummary> {
  signal.throwIfAborted();
  const key = JSON.stringify([
    pack.projectRef,
    pack.currentVersion,
    pack.gameVersion,
    pack.loader,
    pack.requestedVersion,
  ]);
  const hit = recent.get(key);
  if (hit) {
    if (hit.expires > performance.now() && !hit.servers.has(serverId)) {
      hit.servers.add(serverId);
      if (hit.servers.size >= PAGE) recent.delete(key);
      return hit.summary;
    }
    recent.delete(key);
  }
  const inFlight = pending.get(key);
  // Bound even listeners left on the promise by disconnected clients.
  if (inFlight ? inFlight.admitted >= PAGE : pending.size >= LIMIT)
    throw new PlatterError('rate_limited', 'Too many simultaneous pack checks. Try again shortly.');
  const job = inFlight ?? start(key, pack);
  job.admitted++;
  job.readers++;
  job.servers.add(serverId);
  const aborted = new Deferred<never>();
  const cancel = () => {
    // Detach synchronously so an immediate retry starts cleanly.
    if (--job.readers === 0) {
      if (pending.get(key) === job) pending.delete(key);
      job.stop.abort();
    }
    aborted.reject(signal.reason);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([job.result, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
