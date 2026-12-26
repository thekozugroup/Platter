import {
  PlatterError,
  modpackDetailSchema,
  modpackProjectRefSchema,
  modpackSearchSchema,
  modpackVersionSchema,
  modrinthPackSchema,
  type ModpackDetail,
  type ModpackSearch,
  type ModpackSearchQuery,
} from '@platter/shared';
import { z } from 'zod';
import { badRequest, conflict } from '../lib/errors.js';
import { runNative } from '../lib/native.js';
import { modrinthClient } from './modrinth.js';

const MIB = 1024 * 1024;
const CATALOG_LIMIT = 4;
let active = 0;

const pinSchema = z.object({
  project: modrinthPackSchema,
  version: modpackVersionSchema,
  variables: z.object({
    TYPE: z.literal('MODRINTH'),
    MODRINTH_MODPACK: modrinthPackSchema.shape.id,
    MODRINTH_VERSION: modpackVersionSchema.shape.id,
    MODRINTH_LOADER: modpackVersionSchema.shape.loaders.element,
    VERSION: modpackVersionSchema.shape.gameVersions.element,
  }),
});

export interface PackSelection {
  projectRef: string;
  currentVersion?: string | null;
  requestedVersion?: string;
  gameVersion?: string;
  loader?: string;
}

type Job =
  | { op: 'search'; query: ModpackSearchQuery }
  | ({ op: 'detail' } & PackSelection)
  | ({ op: 'pin'; versionId: string | null; legacy: boolean } & PackSelection);

/**
 * Bound the whole operation, including concurrent project and version reads.
 * A per-user rate limit alone cannot cap memory held by many slow requests.
 */
async function resolve<T>(job: Job, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  if (active >= CATALOG_LIMIT) {
    throw new PlatterError('rate_limited', 'The modpack catalogue is busy. Try again shortly.');
  }
  const stop = new AbortController();
  const budget = AbortSignal.timeout(20_000);
  const combined = AbortSignal.any([stop.signal, budget, ...(signal ? [signal] : [])]);
  active++;
  try {
    const client = modrinthClient();
    const parts: (string | Buffer)[] = [];
    if (job.op === 'search') {
      const { q, offset, limit } = job.query;
      const params = new URLSearchParams({
        facets: JSON.stringify([
          ['project_type:modpack'],
          ['server_side:required', 'server_side:optional'],
        ]),
        limit: String(limit),
        offset: String(offset),
      });
      if (q) params.set('query', q);
      const page = await client.getBytes('/search', params, 2 * MIB, combined);
      parts.push('{"op":"search","requestedVersion":null,"response":', page, '}');
    } else {
      const project = modpackProjectRefSchema.safeParse(job.projectRef);
      if (!project.success) throw badRequest('Choose a Modrinth pack ID or slug.');
      const path = `/project/${encodeURIComponent(project.data)}`;
      const [metadata, versions] = await Promise.all([
        client.getBytes(path, null, 2 * MIB, combined),
        client.getBytes(`${path}/version`, null, 8 * MIB, combined),
      ]);
      // Serialize all control fields separately. Rust rejects duplicate and
      // unknown keys, and borrows the two raw JSON bodies without re-encoding.
      const controls = JSON.stringify({
        op: job.op,
        projectRef: project.data,
        currentVersion: job.currentVersion ?? null,
        requestedVersion: job.requestedVersion ?? null,
        gameVersion: job.gameVersion ?? null,
        loader: job.loader ?? null,
        versionId: job.op === 'pin' ? job.versionId : null,
        legacy: job.op === 'pin' && job.legacy,
      });
      parts.push(controls.slice(0, -1), ',"project":', metadata, ',"versions":', versions, '}');
    }
    return await runNative('platter-modpacks', parts, schema, {
      timeoutMs: 5_000,
      signal: combined,
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (budget.aborted)
      throw new PlatterError('service_unavailable', 'Modrinth took too long to respond.');
    throw error;
  } finally {
    stop.abort();
    active--;
  }
}

export function searchModpacks(
  query: ModpackSearchQuery,
  signal?: AbortSignal,
): Promise<ModpackSearch> {
  return resolve({ op: 'search', query }, modpackSearchSchema, signal);
}

export function inspectModpack(
  selection: PackSelection,
  signal?: AbortSignal,
): Promise<ModpackDetail> {
  return resolve({ ...selection, op: 'detail' }, modpackDetailSchema, signal);
}

export async function resolveModpackPin(
  selection: PackSelection & { versionId: string | null; legacy: boolean },
  signal?: AbortSignal,
) {
  const { project, version, variables } = await resolve(
    { ...selection, op: 'pin' },
    pinSchema,
    signal,
  );
  if (
    variables.MODRINTH_MODPACK !== project.id ||
    variables.MODRINTH_VERSION !== version.id ||
    (!selection.legacy && version.id !== selection.versionId) ||
    !version.loaders.includes(variables.MODRINTH_LOADER) ||
    !version.gameVersions.includes(variables.VERSION)
  )
    throw conflict('Modrinth returned inconsistent version metadata. Review the pack again.');
  return {
    projectId: project.id,
    versionId: version.id,
    gameVersion: variables.VERSION,
    loader: variables.MODRINTH_LOADER,
  };
}
