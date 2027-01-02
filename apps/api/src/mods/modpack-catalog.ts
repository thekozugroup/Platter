import {
  PlatterError,
  modpackDetailSchema,
  modpackProjectRefSchema,
  modpackSearchSchema,
  modpackVersionSchema,
  modpackUpdateSummarySchema,
  modrinthPackSchema,
  type CheckModpackFilesRequest,
  type CompareModpackRequest,
  type ModpackDetail,
  type ModpackSearch,
  type ModpackSearchQuery,
} from '@platter/shared';
import { z } from 'zod';
import { badRequest, conflict } from '../lib/errors.js';
import { runNative } from '../lib/native.js';
import { modrinthClient, withModrinthCatalog } from './modrinth.js';

const MIB = 1024 * 1024;

const pinSchema = z.object({
  project: modrinthPackSchema,
  version: modpackVersionSchema,
  archive: z
    .object({ url: z.string().max(2048), sha512: z.string().regex(/^[a-f0-9]{128}$/i) })
    .nullish(),
  variables: z.object({
    TYPE: z.literal('MODRINTH'),
    MODRINTH_MODPACK: modrinthPackSchema.shape.id,
    MODRINTH_VERSION: modpackVersionSchema.shape.id,
    MODRINTH_LOADER: modpackVersionSchema.shape.loaders.element,
    VERSION: modpackVersionSchema.shape.gameVersions.element,
  }),
});

// Defensive agreement with the worker. Misaligned notes can warn an operator
// about the wrong upgrade. Check IDs before forwarding any preview.
const reviewSchema = modpackDetailSchema.refine(({ releaseNotes, versions }) => {
  if (!releaseNotes || releaseNotes.length !== versions.length) return false;
  let total = 0;
  return releaseNotes.every((note, index) => {
    const bytes = Buffer.byteLength(note.text ?? '');
    total += bytes;
    return note.id === versions[index]?.id && bytes <= 4096 && total <= 192 * 1024;
  });
});

export interface PackSelection {
  projectRef: string;
  currentVersion?: string | null;
  requestedVersion?: string;
  gameVersion?: string;
  loader?: string;
}

type Selection = PackSelection & { versionId: string | null; legacy: boolean };

/**
 * Bound the whole operation, including concurrent project and version reads.
 * A per-user rate limit alone cannot cap memory held by many slow requests.
 */
async function withCatalog<T>(
  signal: AbortSignal | undefined,
  use: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const budget = AbortSignal.timeout(20_000);
  const combined = AbortSignal.any([stop.signal, budget, ...(signal ? [signal] : [])]);
  try {
    return await withModrinthCatalog(() => use(combined), combined);
  } catch (error) {
    signal?.throwIfAborted();
    if (budget.aborted)
      throw new PlatterError('service_unavailable', 'Modrinth took too long to respond.');
    throw error;
  } finally {
    stop.abort();
  }
}

export function searchModpacks(
  query: ModpackSearchQuery,
  signal?: AbortSignal,
): Promise<ModpackSearch> {
  return withCatalog(signal, async (combined) => {
    const { q, offset, limit } = query;
    const params = new URLSearchParams({
      facets: JSON.stringify([
        ['project_type:modpack'],
        ['server_side:required', 'server_side:optional'],
      ]),
      limit: String(limit),
      offset: String(offset),
    });
    if (q) params.set('query', q);
    const page = await modrinthClient().getBytes('/search', params, 2 * MIB, combined);
    return runNative(
      'platter-modpacks',
      ['{"op":"search","requestedVersion":null,"response":', page, '}'],
      modpackSearchSchema,
      {
        timeoutMs: 5_000,
        signal: combined,
      },
    );
  });
}

async function fetchProject(
  selection: PackSelection,
  signal: AbortSignal,
  beforeSend?: (signal: AbortSignal) => Promise<void>,
) {
  const project = modpackProjectRefSchema.safeParse(selection.projectRef);
  if (!project.success) throw badRequest('Choose a Modrinth pack ID or slug.');
  const path = `/project/${encodeURIComponent(project.data)}`;
  const client = modrinthClient();
  const stop = beforeSend ? new AbortController() : null;
  const combined = stop ? AbortSignal.any([signal, stop.signal]) : signal;
  const reads = [
    client.getBytes(path, null, 2 * MIB, combined, beforeSend),
    client.getBytes(`${path}/version`, null, 8 * MIB, combined, beforeSend),
  ] as const;
  try {
    const [metadata, versions] = await Promise.all(reads);
    return { projectRef: project.data, metadata, versions };
  } catch (error) {
    // Daily checks own two physical requests. Join both before releasing
    // their slot, even if the sibling is still waiting to check consent.
    if (stop) {
      stop.abort();
      await Promise.allSettled(reads);
    }
    throw error;
  }
}

const release = modpackVersionSchema.pick({ id: true, versionNumber: true }).strict();
const groupedSchema = z
  .object({
    project: modpackUpdateSummarySchema.shape.project.strict(),
    results: z
      .array(
        z.discriminatedUnion('status', [
          z
            .object({ status: z.literal('ok'), current: release, update: release.nullable() })
            .strict(),
          z.object({ status: z.literal('unknown'), current: z.null(), update: z.null() }).strict(),
          z
            .object({ status: z.literal('incompatible'), current: release, update: z.null() })
            .strict(),
        ]),
      )
      .min(1)
      .max(24),
  })
  .strict();

/** Load the current authorized selections *after* admission to the
 * catalog pool. Only public release filters enter the worker. */
export function inspectModpackUpdates<T extends PackSelection>(
  select: (signal: AbortSignal) => Promise<T[]>,
  signal: AbortSignal,
  beforeSend?: (signal: AbortSignal) => Promise<void>,
) {
  return withCatalog(signal, async (combined) => {
    const items = await select(combined);
    combined.throwIfAborted();
    const first = items[0];
    if (!first) return [];
    if (items.length > 24 || items.some((item) => item.projectRef !== first.projectRef))
      throw conflict(
        'Check servers with the same Modrinth project together. Refresh the server list and try again.',
      );
    const { projectRef, metadata, versions } = await fetchProject(first, combined, beforeSend);
    const controls = JSON.stringify({
      op: 'updates',
      projectRef,
      checks: items.map(({ currentVersion, gameVersion, loader }) => ({
        currentVersion,
        gameVersion,
        loader,
      })),
    });
    const { project, results } = await runNative(
      'platter-modpacks',
      [controls.slice(0, -1), ',"project":', metadata, ',"versions":', versions, '}'],
      groupedSchema,
      { timeoutMs: 5_000, maxBuffer: 64 * 1024, signal: combined },
    );
    if (results.length !== items.length)
      throw conflict('The registry returned an incomplete update report. Try again.');
    return results.map((result, index) => {
      const item = items[index]!;
      const { current, update } = result;
      if (
        current &&
        ((current.id !== item.currentVersion && current.versionNumber !== item.currentVersion) ||
          current.id === update?.id)
      )
        throw conflict('Release details changed during the check. Try again.');
      return { item, project, result };
    });
  });
}

// Reuse one catalogue snapshot when verifying both sides of a comparison.
async function loadProject(
  selection: PackSelection,
  signal: AbortSignal,
  includeReleaseNotes = false,
) {
  const { projectRef, metadata, versions } = await fetchProject(selection, signal);
  return function run<T>(schema: z.ZodType<T>, pin?: Pick<Selection, 'versionId' | 'legacy'>) {
    // Rust rejects duplicate or unknown control fields and borrows the two
    // raw JSON bodies without making intermediate JS objects.
    const controls = JSON.stringify({
      op: pin ? 'pin' : 'detail',
      ...(!pin && includeReleaseNotes && { includeReleaseNotes: true }),
      projectRef,
      currentVersion: selection.currentVersion ?? null,
      requestedVersion: selection.requestedVersion ?? null,
      gameVersion: selection.gameVersion ?? null,
      loader: selection.loader ?? null,
      versionId: pin?.versionId ?? null,
      legacy: pin?.legacy ?? false,
    });
    return runNative(
      'platter-modpacks',
      [controls.slice(0, -1), ',"project":', metadata, ',"versions":', versions, '}'],
      schema,
      { timeoutMs: 5_000, signal },
    );
  };
}

export function inspectModpack(
  selection: PackSelection,
  signal?: AbortSignal,
  includeReleaseNotes = false,
): Promise<ModpackDetail> {
  return withCatalog(signal, async (combined) => {
    const read = await loadProject(selection, combined, includeReleaseNotes);
    return read(includeReleaseNotes ? reviewSchema : modpackDetailSchema);
  });
}

type ReadProject = Awaited<ReturnType<typeof loadProject>>;

async function verifyPin(read: ReadProject, selection: Pick<Selection, 'versionId' | 'legacy'>) {
  const { project, version, variables, archive } = await read(pinSchema, selection);
  if (
    variables.MODRINTH_MODPACK !== project.id ||
    variables.MODRINTH_VERSION !== version.id ||
    (!selection.legacy && version.id !== selection.versionId) ||
    !version.loaders.includes(variables.MODRINTH_LOADER) ||
    !version.gameVersions.includes(variables.VERSION)
  )
    throw conflict('Modrinth returned inconsistent version metadata. Review the pack again.');
  return {
    archive,
    size: version.size,
    projectId: project.id,
    versionId: version.id,
    gameVersion: variables.VERSION,
    loader: variables.MODRINTH_LOADER,
  };
}

type Pin = Awaited<ReturnType<typeof verifyPin>>;
type ArchiveIdentity = Pick<Pin, 'projectId' | 'versionId' | 'gameVersion' | 'loader' | 'size'> & {
  sha512: string;
};

// Only remember conclusive mismatches from verified archives. Keep memory
// bounded and key on the current registry digest so corrected releases work.
const incompatibleArchives = new Set<string>();
const MAX_INCOMPATIBLE_ARCHIVES = 1024;

function archiveKey({ projectId, versionId, gameVersion, loader, size, sha512 }: ArchiveIdentity) {
  return JSON.stringify([projectId, versionId, gameVersion, loader, size, sha512.toLowerCase()]);
}

export function rememberIncompatibleArchive(archive: ArchiveIdentity) {
  const key = archiveKey(archive);
  incompatibleArchives.delete(key);
  incompatibleArchives.add(key);
  if (incompatibleArchives.size > MAX_INCOMPATIBLE_ARCHIVES) {
    const oldest = incompatibleArchives.values().next().value;
    if (oldest !== undefined) incompatibleArchives.delete(oldest);
  }
}

export function resolveModpackPin(selection: Selection, signal?: AbortSignal) {
  return withCatalog(signal, async (combined) => {
    const read = await loadProject(selection, combined);
    const { archive, size, ...pin } = await verifyPin(read, selection);
    if (archive && incompatibleArchives.has(archiveKey({ ...pin, size, sha512: archive.sha512 }))) {
      throw conflict(
        'The NeoForge build in this modpack targets a different Minecraft version. Choose a different release.',
      );
    }
    return pin;
  });
}

async function archiveFor(
  read: ReadProject,
  input: CheckModpackFilesRequest,
  versionId = input.expectedVersion,
  expectedSize = input.currentSize,
) {
  const pin = await verifyPin(read, { versionId, legacy: false }).catch((error: unknown) => {
    if (
      error instanceof PlatterError &&
      (error.code === 'bad_request' || error.code === 'not_found')
    )
      throw conflict(
        'A requested release is no longer compatible or available. Check for updates again.',
      );
    throw error;
  });
  if (
    pin.projectId !== input.projectId ||
    pin.gameVersion !== input.gameVersion ||
    pin.loader !== input.loader ||
    pin.size !== expectedSize
  )
    throw conflict('The pack details changed. Check for updates again.');
  if (!pin.archive)
    throw new PlatterError(
      'service_unavailable',
      'File checks need a published SHA-512 checksum and a direct Modrinth release download.',
      { details: { packCheck: ['metadata'] }, retryable: false },
    );
  const { archive, ...identity } = pin;
  return { ...archive, ...identity };
}

export function resolveCurrentArchive(
  selection: PackSelection,
  input: CheckModpackFilesRequest,
  signal: AbortSignal,
) {
  return withCatalog(signal, async (combined) =>
    archiveFor(await loadProject(selection, combined), input),
  );
}

export function resolveComparisonArchives(
  selection: PackSelection,
  input: CompareModpackRequest,
  signal: AbortSignal,
) {
  return withCatalog(signal, async (combined) => {
    const read = await loadProject(selection, combined);
    const current = await archiveFor(read, input);
    const target = await archiveFor(read, input, input.versionId, input.targetSize);
    return { current, target };
  });
}
