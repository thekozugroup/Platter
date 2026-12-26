import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../db.js';
import type { Server as ServerRecord } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { PlatterError, type Blueprint } from '@platter/shared';
import { minecraftModTarget, parseMinecraftVersion } from '../blueprints/index.js';
import { conflict, internal, notFound } from '../lib/errors.js';
import { withSnapshotGuard } from '../lib/restore-guard.js';
import { withIdleServerLock } from './lifecycle.js';
import { parseServerVariables } from '../lib/server-variables.js';
import {
  installAndRecord,
  MAX_TRACKED_MODS,
  safeModFilename,
  readModManifest,
  recordInstalledMod,
  uninstallAndForget,
} from '../mods/install.js';
import { verifyInstalledJars } from '../mods/verify.js';
import {
  getModProvider,
  searchAllSources,
  type AggregateModSearchResult,
  type ModDetail,
  type ModSearchQuery,
  type ModSource,
  type ModVersion,
} from '../mods/registry.js';
import {
  acceptedLoaders,
  assertServerAcceptsMods,
  chooseCompatibleVersion,
  compatibleVersionList,
  explainIncompatibility,
  installTargetFor,
  isServerModProject,
  modKey,
  resolveModInstall,
  versionBelongsTo,
  type InstalledMod,
  type ModServerContext,
  type Resolution,
} from '../mods/resolve.js';
import { getBlueprint } from './blueprints.js';

/**
 * Mods, from the server's point of view.
 *
 * This module is where a `Server` row becomes the compatibility context the resolver needs —
 * which Minecraft version, which loader, what is already installed — and where a resolved plan
 * becomes files on disk. It is deliberately the *only* thing that calls the installer, and the
 * only exported path to it is `withModChange`, used by `services/proposals.ts` for a
 * human approval. There is no `installMod(serverId, slug)` here, because that function is
 * precisely the one an agent must not be able to call. See docs/ARCHITECTURE.md §4.
 */

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/** Stored value, falling back to the blueprint's own default — the same precedence a boot uses. */
function variableValue(
  blueprint: Blueprint,
  values: Readonly<Record<string, string>>,
  key: string,
): string {
  const stored = values[key];
  if (stored !== undefined && stored.length > 0) return stored;
  const declared = blueprint.variables.find((variable) => variable.key === key);
  return declared?.default === null || declared?.default === undefined
    ? ''
    : String(declared.default);
}

/**
 * Refuses the games that have no mod story rather than offering a broken one.
 *
 * `features.mods` is the blueprint's own answer, and today only Minecraft: Java sets it. The
 * message names the game so the operator is not left wondering whether they missed a setting.
 */
function requireModCapableBlueprint(server: ServerRecord): Blueprint {
  const blueprint = getBlueprint(server.blueprintKey);
  if (!blueprint.features.mods) {
    throw new PlatterError(
      'invalid_state',
      `Platter's mod browser does not support ${blueprint.game} yet. Add mods through the file manager instead.`,
    );
  }
  return blueprint;
}

/**
 * Builds the compatibility context for a server.
 *
 * The one subtle decision is `gameVersion`. A server pinned to `LATEST` or `SNAPSHOT` has no
 * knowable version, and the honest answer is null — the resolver then skips the game-version
 * constraint and says out loud that it did, rather than silently approving a 1.16 mod for a
 * server that is actually running 1.21.
 */
export async function buildModContext(
  server: ServerRecord,
  log?: FastifyBaseLogger,
  strictManifest = false,
): Promise<ModServerContext> {
  const blueprint = requireModCapableBlueprint(server);
  const values = parseServerVariables(server.variables, server.id, log);

  const serverType = variableValue(blueprint, values, 'TYPE').trim().toUpperCase();
  assertServerAcceptsMods(serverType);

  const target = minecraftModTarget(serverType);
  if (target === null) throw internal(`Server type ${serverType} has no install target`);

  const rawVersion = variableValue(blueprint, values, 'VERSION').trim();
  const parsed = parseMinecraftVersion(rawVersion);
  const gameVersion = parsed !== null && parsed.channel !== 'alias' ? parsed.raw : null;

  return {
    serverId: server.id,
    serverName: server.name,
    blueprintKey: server.blueprintKey,
    serverType,
    gameVersion,
    loaders: acceptedLoaders(serverType, values['MODRINTH_LOADER']),
    target,
    installed: await readModManifest(server.id, strictManifest),
  };
}

// ---------------------------------------------------------------------------
// Browsing
// ---------------------------------------------------------------------------

export interface ServerModSearchOptions {
  query?: string | null;
  categories?: readonly string[];
  sources?: readonly ModSource[];
  /** Overrides the server's own Minecraft version; `null` drops the constraint entirely. */
  gameVersion?: string | null;
  limit: number;
  offset: number;
  signal?: AbortSignal;
}

/**
 * Searches every configured source, pre-filtered to what this server could actually load.
 *
 * The loader facet is the server's accepted list, not its single type, so a Paper server finds
 * Bukkit and Spigot plugins too. `serverSideOnly` keeps client-only mods — shaders, HUD
 * tweaks — out of a list where every entry implies "install this on the server".
 */
export async function searchServerMods(
  server: ServerRecord,
  options: ServerModSearchOptions,
  log?: FastifyBaseLogger,
): Promise<AggregateModSearchResult> {
  const context = await buildModContext(server, log);
  const query: ModSearchQuery = {
    query: options.query ?? null,
    gameVersion: options.gameVersion === undefined ? context.gameVersion : options.gameVersion,
    loaders: context.loaders,
    categories: options.categories ?? [],
    projectType: context.target === 'plugins' ? 'plugin' : 'mod',
    serverSideOnly: true,
    limit: options.limit,
    offset: options.offset,
  };
  const results = await searchAllSources(query, options.sources, options.signal);
  return { ...results, hits: results.hits.filter(isServerModProject) };
}

/** A slug is legal for an initial lookup. All version lookups use the actual project ID. */
async function serverModProject(
  source: ModSource,
  ref: string,
  signal?: AbortSignal,
): Promise<ModDetail> {
  const detail = await getModProvider(source).getProject(ref, signal);
  if (
    detail.source !== source ||
    !detail.projectId ||
    (detail.projectId !== ref && detail.slug.toLowerCase() !== ref.toLowerCase())
  ) {
    throw conflict('The registry returned a different project. Check the project ID or slug.');
  }
  if (!isServerModProject(detail)) {
    throw conflict(
      'Choose an individual server mod or plugin. Install modpacks through the server type picker.',
    );
  }
  return detail;
}

export interface ServerModDetail {
  mod: ModDetail;
  /** Versions this server could load, newest first. */
  compatibleVersions: ModVersion[];
  /** The record for this project if it is already installed. */
  installed: InstalledMod | null;
  /** Where its artifact would land, or null when this server cannot load it at all. */
  target: 'mods' | 'plugins' | null;
  /** Set when nothing is compatible, and says which constraint failed. */
  incompatibleReason: string | null;
}

export async function getServerMod(
  server: ServerRecord,
  source: ModSource,
  ref: string,
  signal?: AbortSignal,
  log?: FastifyBaseLogger,
): Promise<ServerModDetail> {
  const context = await buildModContext(server, log);
  const provider = getModProvider(source);

  const mod = await serverModProject(source, ref, signal);
  const listed = await provider.listVersions(
    mod.projectId,
    { gameVersion: context.gameVersion, loaders: context.loaders },
    signal,
  );
  const versions = listed.filter((version) => versionBelongsTo(version, mod));

  const { compatible, best } = compatibleVersionList(context, versions);

  return {
    mod,
    compatibleVersions: compatible,
    installed:
      context.installed.find(
        (entry) => entry.source === source && entry.projectId === mod.projectId,
      ) ?? null,
    target: best ? installTargetFor(context.serverType, best.loaders) : null,
    incompatibleReason:
      compatible.length > 0 ? null : explainIncompatibility(mod.title, context, versions, mod.url),
  };
}

export async function listServerModVersions(
  server: ServerRecord,
  source: ModSource,
  ref: string,
  signal?: AbortSignal,
  log?: FastifyBaseLogger,
): Promise<ModVersion[]> {
  return (await getServerMod(server, source, ref, signal, log)).compatibleVersions;
}

export function listInstalledMods(server: ServerRecord): Promise<InstalledMod[]> {
  return readModManifest(server.id);
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

export interface ModUpdate {
  installed: InstalledMod;
  latest: ModVersion;
  /** True when the only newer compatible build is a beta or alpha. */
  prerelease: boolean;
}

/** One upstream request per installed mod, so the fan-out is capped in both directions. */
const UPDATE_CHECK_CONCURRENCY = 4;
const MAX_UPDATE_CHECKS = 60;

export const modUpdateCursorSchema = z.string().regex(/^[1-9][0-9]{0,2}\.[0-9a-f]{64}$/);
export const modUpdateCoverageSchema = z.object({
  // Counts are per page, except for total which covers the entire manifest.
  checked: z.number().int().nonnegative(),
  unavailable: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  revision: z.string(),
  nextCursor: modUpdateCursorSchema.nullable(),
});

export function modInventoryRevision(mods: readonly InstalledMod[]): string {
  return createHash('sha256').update(JSON.stringify(mods)).digest('hex');
}

// A cursor is a position in one server's ordered manifest under one set of
// loader/version constraints. It confers no access and stores no session state.
function updateSnapshot(context: ModServerContext, revision: string): string {
  const { serverId, serverType, loaders, gameVersion } = context;
  return createHash('sha256')
    .update(JSON.stringify([serverId, serverType, loaders, gameVersion, revision]))
    .digest('hex');
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function checkModUpdates(
  server: ServerRecord,
  signal?: AbortSignal,
  log?: FastifyBaseLogger,
  cursor?: string,
): Promise<{ data: ModUpdate[]; coverage: z.infer<typeof modUpdateCoverageSchema> }> {
  signal?.throwIfAborted();
  const context = await buildModContext(server, log, true);
  const revision = modInventoryRevision(context.installed);
  const snapshot = updateSnapshot(context, revision);
  const total = context.installed.length;
  const offset = cursor === undefined ? 0 : Number(cursor.split('.')[0]);
  const stale = () =>
    conflict('The installed mods or server settings changed. Start a new update check.');
  if (
    cursor !== undefined &&
    (offset < 1 ||
      offset >= total ||
      offset % MAX_UPDATE_CHECKS !== 0 ||
      cursor !== offset + '.' + snapshot)
  ) {
    throw stale();
  }
  const candidates = context.installed.slice(offset, offset + MAX_UPDATE_CHECKS);
  const next = offset + candidates.length;
  // A throttled registry cannot verify this page. Stop the other workers
  // and let the caller retry the same cursor without losing earlier pages.
  const stop = new AbortController();
  const batch = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const found = await mapWithConcurrency(
    candidates,
    UPDATE_CHECK_CONCURRENCY,
    async (mod): Promise<ModUpdate | null | 'unavailable'> => {
      batch.throwIfAborted();
      try {
        const versions = await getModProvider(mod.source).listVersions(
          mod.projectId,
          {
            gameVersion: context.gameVersion,
            loaders: context.loaders,
            ...(mod.source === 'modrinth' && !mod.publishedAt
              ? { installedVersionId: mod.versionId }
              : {}),
          },
          batch,
        );
        // Older manifests may lack a publication date. Recover it only from an
        // exact match. Without a baseline no release can be called newer.
        const baseline =
          mod.publishedAt ??
          versions.find((candidate) => versionBelongsTo(candidate, mod, mod.versionId))
            ?.publishedAt;
        const published = Date.parse(baseline ?? '');
        // A missing baseline or a provider returning no usable builds is not
        // evidence that this mod is current.
        const comparable = versions.filter(
          (candidate) =>
            versionBelongsTo(candidate, mod) &&
            Number.isFinite(Date.parse(candidate.publishedAt ?? '')),
        );
        if (!Number.isFinite(published) || !chooseCompatibleVersion(context, comparable).version)
          return 'unavailable';
        const newer = comparable.filter(
          (candidate) =>
            candidate.versionId !== mod.versionId &&
            Date.parse(candidate.publishedAt ?? '') > published,
        );
        const choice = chooseCompatibleVersion(context, newer);
        if (!choice.version) return null;
        return {
          installed: mod,
          latest: choice.version,
          prerelease: choice.prerelease,
        } satisfies ModUpdate;
      } catch (error) {
        batch.throwIfAborted();
        if (error instanceof PlatterError && error.code === 'rate_limited') {
          stop.abort(error);
          throw error;
        }
        log?.warn(
          { err: error, serverId: server.id, projectId: mod.projectId },
          'mod update check failed',
        );
        return 'unavailable';
      }
    },
  );

  // An upstream check can take long enough for an approval, removal or
  // loader change. Recheck before presenting even a one-page all-clear.
  signal?.throwIfAborted();
  const current = await prisma.server.findUnique({ where: { id: server.id } });
  if (!current) throw notFound('server');
  const fresh = await buildModContext(current, log, true);
  if (updateSnapshot(fresh, modInventoryRevision(fresh.installed)) !== snapshot) throw stale();
  const unavailable = found.filter((entry) => entry === 'unavailable').length;
  return {
    data: found.filter((entry): entry is ModUpdate => entry !== null && entry !== 'unavailable'),
    coverage: {
      checked: candidates.length - unavailable,
      unavailable,
      total,
      revision,
      nextCursor: next < total ? next + '.' + snapshot : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface ModPlan {
  context: ModServerContext;
  detail: ModDetail;
  version: ModVersion;
  resolution: Resolution;
}

/**
 * Resolves a specific mod (and optionally a specific version) against a server.
 *
 * Produces a plan and never touches the filesystem, which is what lets both `propose` and
 * `approve` call it — the first to snapshot what a human will be shown, the second to check
 * that the answer has not changed since.
 */
export async function planModInstall(
  server: ServerRecord,
  source: ModSource,
  projectRef: string,
  versionRef: string | null,
  signal?: AbortSignal,
  log?: FastifyBaseLogger,
): Promise<ModPlan> {
  const context = await buildModContext(server, log);
  const provider = getModProvider(source);
  const detail = await serverModProject(source, projectRef, signal);

  let version: ModVersion;
  if (versionRef !== null) {
    version = await provider.getVersion(versionRef, detail.projectId, signal);
    if (!versionBelongsTo(version, detail, versionRef)) {
      throw conflict(
        'The requested version does not belong to this project or match its version ID.',
      );
    }
  } else {
    const listed = await provider.listVersions(
      detail.projectId,
      { gameVersion: context.gameVersion, loaders: context.loaders },
      signal,
    );
    const versions = listed.filter((candidate) => versionBelongsTo(candidate, detail));
    const choice = chooseCompatibleVersion(context, versions);
    if (!choice.version) {
      throw new PlatterError(
        'conflict',
        explainIncompatibility(detail.title, context, versions, detail.url),
      );
    }
    version = choice.version;
  }

  const resolution = await resolveModInstall({
    context,
    root: { detail, version },
    ...(signal ? { signal } : {}),
  });

  return { context, detail, version, resolution };
}

// ---------------------------------------------------------------------------
// Applying — reachable only from an approved proposal
// ---------------------------------------------------------------------------

// A single reviewer owns the live tree from the fresh dependency lookup
// through publication. Power changes, other installs and file-manager writes
// must not invalidate the plan between verification and publication.
export type ModInstaller = (
  resolution: Resolution,
  options: ApplyOptions,
) => Promise<InstalledMod[]>;

export async function withModChange<T>(
  server: ServerRecord,
  change: (install: ModInstaller) => Promise<T>,
): Promise<T> {
  return withSnapshotGuard(server.id, () =>
    withIdleServerLock(server.id, () =>
      change((resolution, options) => applyResolution(server, resolution, options)),
    ),
  );
}

export interface ApplyOptions {
  actorId: string | null;
  actorName: string | null;
  proposalId: string | null;
  signal?: AbortSignal;
}

/** A crash can leave every file recorded before the review is marked
 * complete. Reconcile only files already attributed to this proposal. */
export function canFinishInstall(
  resolution: Resolution,
  manifest: readonly InstalledMod[],
  proposalId: string | null,
) {
  return (
    !!proposalId &&
    resolution.install.length === 0 &&
    !resolution.problems.some((problem) => problem.severity === 'error') &&
    resolution.satisfied.some((entry) =>
      manifest.some(
        (mod) =>
          mod.proposalId === proposalId &&
          mod.source === entry.source &&
          mod.projectId === entry.projectId &&
          mod.versionId === entry.version.versionId,
      ),
    )
  );
}

/**
 * Downloads and records every entry in a resolved plan.
 *
 * Each mod is recorded the moment its file lands, so a failure part-way through leaves a
 * manifest that describes exactly what is on disk. The alternative — recording everything at
 * the end — would leave orphan jars the update check could never see.
 *
 * The superseded file is deleted only after the replacement is verified and renamed into
 * place, so an interrupted update leaves the old, working mod behind rather than nothing.
 */
async function applyResolution(
  server: ServerRecord,
  resolution: Resolution,
  options: ApplyOptions,
): Promise<InstalledMod[]> {
  const manifest = await readModManifest(server.id, true);
  const entries = [...resolution.install, ...resolution.satisfied];
  if (
    (!resolution.installable && !canFinishInstall(resolution, manifest, options.proposalId)) ||
    entries.some((entry) => !versionBelongsTo(entry.version, entry))
  ) {
    throw new PlatterError('conflict', 'That plan has unresolved problems and was not installed.');
  }
  const previous = new Map(manifest.map((mod) => [modKey(mod.source, mod.projectId), mod]));
  const owners = new Map<string, string>();
  const claim = (key: string, target: string, filename: string) => {
    const relative = target + '/' + safeModFilename(filename);
    const normalized = relative.normalize('NFC').toLowerCase();
    const owner = owners.get(normalized);
    if (owner && owner !== key) throw conflict(relative + ' is already used by another project.');
    owners.set(normalized, key);
  };
  for (const entry of manifest)
    claim(modKey(entry.source, entry.projectId), entry.target, entry.filename);
  const projects = new Set<string>();
  for (const planned of entries) {
    const key = modKey(planned.source, planned.projectId);
    if (projects.has(key)) throw conflict('The installation plan contains a duplicate project.');
    projects.add(key);
    claim(key, planned.target, planned.version.file.filename);
  }
  if (new Set([...projects, ...previous.keys()]).size > MAX_TRACKED_MODS)
    throw conflict('This server cannot track more than ' + MAX_TRACKED_MODS + ' mods.');
  // A matching provider ID is only a hint. Check both the public artifact
  // and the actual bytes before omitting a file from this installation.
  const satisfied = resolution.satisfied.map((entry) => {
    const mod = previous.get(modKey(entry.source, entry.projectId));
    const file = entry.version.file;
    if (
      !mod ||
      mod.versionId !== entry.version.versionId ||
      mod.target !== entry.target ||
      mod.filename !== safeModFilename(file.filename) ||
      (file.sizeBytes !== 0 && mod.sizeBytes !== file.sizeBytes) ||
      (!file.sha512 && !file.sha1) ||
      (file.sha512 && file.sha512.toLowerCase() !== mod.sha512?.toLowerCase()) ||
      (file.sha1 && file.sha1.toLowerCase() !== mod.sha1?.toLowerCase())
    ) {
      throw conflict(
        'The recorded file for ' + entry.title + ' does not match the reviewed version.',
      );
    }
    return mod;
  });
  await verifyInstalledJars(server.id, satisfied, options.signal);
  const installed = satisfied.filter(
    (mod) => options.proposalId && mod.proposalId === options.proposalId,
  );
  for (const planned of resolution.install) {
    const superseded = previous.get(modKey(planned.source, planned.projectId));
    const replacing =
      superseded &&
      superseded.filename === safeModFilename(planned.version.file.filename) &&
      superseded.target === planned.target;
    const saved = await installAndRecord(
      {
        serverId: server.id,
        target: planned.target,
        source: planned.source,
        file: planned.version.file,
        signal: options.signal,
        previous: replacing ? superseded : undefined,
        superseded: replacing ? undefined : superseded,
      },
      async (downloaded) => {
        const record: InstalledMod = {
          source: planned.source,
          projectId: planned.projectId,
          versionId: planned.version.versionId,
          slug: planned.slug,
          title: planned.title,
          versionNumber: planned.version.versionNumber,
          filename: downloaded.filename,
          target: planned.target,
          sizeBytes: downloaded.sizeBytes,
          sha512: downloaded.sha512,
          sha1: downloaded.sha1,
          gameVersions: planned.version.gameVersions,
          loaders: planned.version.loaders,
          publishedAt: planned.version.publishedAt,
          installedAt: new Date().toISOString(),
          installedById: options.actorId,
          installedByName: options.actorName,
          proposalId: options.proposalId,
        };
        await recordInstalledMod(server.id, record, superseded ?? null);
        return record;
      },
    );
    installed.push(saved);
  }

  return installed;
}

/**
 * Removes an installed mod's file and its manifest row.
 *
 * `ref` may be the project id or the slug: the id is what the manifest stores, but the slug is
 * what a person reads off the mod's page, and answering 404 to the one they can actually see
 * would be a poor joke.
 */
export async function removeInstalledMod(
  server: ServerRecord,
  source: ModSource,
  ref: string,
): Promise<InstalledMod> {
  return withModChange(server, async () => {
    const manifest = await readModManifest(server.id, true);
    const exact = manifest.find((mod) => mod.source === source && mod.projectId === ref);
    const slugs = manifest.filter((mod) => mod.source === source && mod.slug === ref);
    if (!exact && slugs.length > 1) {
      throw conflict('Several projects share this slug. Choose the project by ID.');
    }
    const match = exact ?? slugs[0];
    if (!match) throw notFound('installed mod');

    const removed = await uninstallAndForget(server.id, match);
    if (!removed) throw notFound('installed mod');
    return removed;
  });
}
