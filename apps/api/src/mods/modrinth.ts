import { z } from 'zod';
import { PlatterError } from '@platter/shared';
import { runNative } from '../lib/native.js';
import { workerPool } from '../lib/worker-pool.js';
import { retry, sleep } from '../lib/async.js';
import { readBoundedBody } from '../lib/read-body.js';
import type {
  ModDetail,
  ModProvider,
  ModSearchQuery,
  ModSearchResult,
  ModSummary,
  ModVersion,
  ModVersionFilter,
} from './registry.js';

/**
 * Modrinth, API v2. No key required.
 *
 * Two things the docs are emphatic about and which are implemented here rather than left to
 * chance: send a User-Agent that identifies the application and a way to contact its authors,
 * and stay inside the published rate limit. An anonymous client that discovers the limit by
 * being 429'd has already degraded the service for everyone else behind the same address, so
 * this client tracks the `X-Ratelimit-*` headers and pauses itself before it is told to.
 */

const DEFAULT_BASE_URL = 'https://api.modrinth.com/v2';

/**
 * Lets an operator point the client at a mirror, a caching proxy, or an internal instance —
 * the same reason `PLATTER_CONTACT` is read here rather than added to `config.ts`, which
 * belongs to another module and has no key for either. An install with no egress to
 * api.modrinth.com is a real deployment, not a hypothetical, and without this the mod
 * browser has no way to be pointed anywhere else.
 */
function defaultBaseUrl(): string {
  const override = process.env['MODRINTH_BASE_URL']?.trim();
  return override && override.length > 0 ? override : DEFAULT_BASE_URL;
}

/**
 * Read straight from the environment because `config.ts` belongs to another module and has no
 * key for this. `PLATTER_CONTACT` is the useful half: Modrinth asks for a way to reach the
 * operator of a busy client, and an install that sets it gets a warning instead of a block.
 */
export function modrinthUserAgent(): string {
  const contact = process.env['PLATTER_CONTACT']?.trim();
  const base = 'Platter/0.1.0 (+https://github.com/thekozugroup/Platter)';
  return contact && contact.length > 0 ? `${base} (${contact})` : base;
}

const REQUEST_TIMEOUT_MS = 15_000;

/** Requests left in the window below which the client waits for the reset rather than racing it. */
const RATE_LIMIT_RESERVE = 5;

/** A window is a minute; never sleep longer than one, whatever the header claims. */
const MAX_RATE_LIMIT_WAIT_MS = 65_000;

const MAX_SEARCH_LIMIT = 100;
const MAX_SEARCH_BYTES = 2 * 1024 * 1024;
// Project details can contain long Markdown and many release IDs. Keep the
// full version endpoint's independent 16 MiB budget for the Rust worker.
const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_TEAM_BYTES = 1024 * 1024;
const MAX_VERSIONS = 200;
const MODRINTH_ID = /^[A-Za-z0-9]{8}$/;

// Hold a slot from the first HTTP read through native normalization. Sharing
// the budget with the pack catalogue caps memory across concurrent servers.
export const withModrinthCatalog = workerPool(4, 16, 'Modrinth is busy. Try again shortly.');

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

/**
 * Only the fields Platter actually uses are declared, and enums fall back rather than throw:
 * Modrinth adding a `version_type` this build has never heard of must not take mod search
 * down. Unknown keys are dropped by zod, so a new field is free.
 */
const sideSchema = z.enum(['required', 'optional', 'unsupported', 'unknown']).catch('unknown');

// Preserve an unfamiliar hit alongside valid results, but never infer
// an installable type from a missing or unknown registry field.
const projectTypeSchema = z
  .enum(['mod', 'modpack', 'resourcepack', 'shader', 'datapack', 'plugin', 'world', 'other'])
  .catch('other');

// z.array(...).max() validates every child before checking cardinality.
// Reject oversized provider lists before creating per-row objects.
const boundedList = (limit: number) =>
  z.custom<unknown[]>((items) => Array.isArray(items) && items.length <= limit);
const tagsSchema = boundedList(4096).pipe(z.array(z.string())).default([]);

const searchHitSchema = z.object({
  project_id: z.string(),
  project_type: projectTypeSchema,
  slug: z.string(),
  title: z.string(),
  description: z.string().default(''),
  author: z.string().nullish(),
  categories: tagsSchema,
  display_categories: tagsSchema,
  versions: tagsSchema,
  downloads: z.number().default(0),
  follows: z.number().default(0),
  icon_url: z.string().nullish(),
  date_modified: z.string().nullish(),
  license: z.string().nullish(),
  client_side: sideSchema.default('unknown'),
  server_side: sideSchema.default('unknown'),
});

const searchResponseSchema = (limit: number) =>
  z.object({
    hits: boundedList(limit).pipe(z.array(searchHitSchema)).default([]),
    offset: z.number().default(0),
    limit: z.number().default(0),
    total_hits: z.number().default(0),
  });

const projectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  project_type: projectTypeSchema,
  title: z.string(),
  description: z.string().default(''),
  body: z.string().default(''),
  categories: tagsSchema,
  additional_categories: tagsSchema,
  game_versions: tagsSchema,
  loaders: tagsSchema,
  downloads: z.number().default(0),
  followers: z.number().default(0),
  icon_url: z.string().nullish(),
  issues_url: z.string().nullish(),
  source_url: z.string().nullish(),
  wiki_url: z.string().nullish(),
  discord_url: z.string().nullish(),
  updated: z.string().nullish(),
  client_side: sideSchema.default('unknown'),
  server_side: sideSchema.default('unknown'),
  license: z
    .object({ id: z.string().nullish(), name: z.string().nullish(), url: z.string().nullish() })
    .nullish(),
  donation_urls: boundedList(256)
    .pipe(z.array(z.object({ platform: z.string().nullish(), url: z.string().nullish() })))
    .default([]),
  gallery: boundedList(1024)
    .pipe(
      z.array(
        z.object({
          url: z.string(),
          featured: z.boolean().default(false),
          title: z.string().nullish(),
          description: z.string().nullish(),
        }),
      ),
    )
    .default([]),
});

const memberSchema = z.object({
  role: z.string().default(''),
  user: z.object({ username: z.string().default(''), name: z.string().nullish() }),
});

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

function nullish(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
}

function projectUrl(slug: string, projectType: string): string {
  // Modrinth routes plugins, datapacks and mods all under /mod in practice; the others have
  // their own segment. Getting this wrong only costs a redirect, never a broken link.
  const segment =
    projectType === 'modpack' || projectType === 'resourcepack' || projectType === 'shader'
      ? projectType
      : 'mod';
  return `https://modrinth.com/${segment}/${slug}`;
}

function toSummary(hit: z.infer<typeof searchHitSchema>): ModSummary {
  return {
    source: 'modrinth',
    projectId: hit.project_id,
    slug: hit.slug,
    title: hit.title,
    summary: hit.description,
    author: nullish(hit.author),
    iconUrl: nullish(hit.icon_url),
    downloads: Math.max(0, Math.trunc(hit.downloads)),
    follows: Math.max(0, Math.trunc(hit.follows)),
    // `display_categories` is the human-facing subset; the raw list also carries loader tags,
    // which are already reported separately and would read as nonsense in a category chip.
    categories: hit.display_categories.length > 0 ? hit.display_categories : hit.categories,
    loaders: [],
    gameVersions: hit.versions,
    clientSide: hit.client_side,
    serverSide: hit.server_side,
    license: nullish(hit.license),
    projectType: hit.project_type,
    updatedAt: nullish(hit.date_modified),
    url: projectUrl(hit.slug, hit.project_type),
  };
}

function toDetail(project: z.infer<typeof projectSchema>, author: string | null): ModDetail {
  const license = project.license ?? null;
  return {
    source: 'modrinth',
    projectId: project.id,
    slug: project.slug,
    title: project.title,
    summary: project.description,
    author,
    iconUrl: nullish(project.icon_url),
    downloads: Math.max(0, Math.trunc(project.downloads)),
    follows: Math.max(0, Math.trunc(project.followers)),
    categories: [...project.categories, ...project.additional_categories],
    loaders: project.loaders,
    gameVersions: project.game_versions,
    clientSide: project.client_side,
    serverSide: project.server_side,
    license: nullish(license?.name) ?? nullish(license?.id),
    projectType: project.project_type,
    updatedAt: nullish(project.updated),
    url: projectUrl(project.slug, project.project_type),
    description: project.body,
    descriptionFormat: 'markdown',
    gallery: project.gallery.map((image) => ({
      url: image.url,
      title: nullish(image.title),
      description: nullish(image.description),
      featured: image.featured,
    })),
    licenseUrl: nullish(license?.url),
    sourceUrl: nullish(project.source_url),
    issuesUrl: nullish(project.issues_url),
    wikiUrl: nullish(project.wiki_url),
    discordUrl: nullish(project.discord_url),
    donationUrls: project.donation_urls.flatMap((entry) => {
      const url = nullish(entry.url);
      return url === null ? [] : [{ platform: nullish(entry.platform) ?? 'Donate', url }];
    }),
  };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ModrinthOptions {
  /** Injected by tests. Nothing here reaches the network when this is supplied. */
  fetch?: FetchLike;
  baseUrl?: string;
  userAgent?: string;
}

// Retry-After accepts seconds or an HTTP date. A malformed response must
// never park the shared catalogue client beyond one normal window.
function retryDelayMs(headers: Headers, now: number): number {
  const value = headers.get('retry-after')?.trim();
  if (!value) return 0;
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : value.endsWith(' GMT')
      ? Date.parse(value) - now
      : 0;
  return ms > 0 ? Math.min(ms, MAX_RATE_LIMIT_WAIT_MS) : 0;
}

function upstreamError(status: number, waitMs = 0): PlatterError {
  if (status === 404) return new PlatterError('not_found', 'Modrinth does not have that project.');
  if (status === 410)
    return new PlatterError('not_found', 'That project was removed from Modrinth.');
  if (status === 429) {
    const seconds = Math.ceil(waitMs / 1000);
    const when =
      seconds > 0 ? 'in ' + seconds + (seconds === 1 ? ' second' : ' seconds') : 'shortly';
    return new PlatterError(
      'rate_limited',
      'Platter reached Modrinth’s request limit. Try again ' + when + '.',
      { retryable: false },
    );
  }
  if (status === 400 || status === 422) {
    return new PlatterError('bad_request', 'Modrinth rejected that query.');
  }
  if (status >= 500) {
    return new PlatterError('service_unavailable', 'Modrinth is not responding.', {
      retryable: true,
    });
  }
  // An upstream error page can be arbitrarily large. Only retain its status.
  return new PlatterError('service_unavailable', 'Modrinth returned an unexpected response.', {
    retryable: false,
    cause: new Error(`modrinth ${status}`),
  });
}

export class ModrinthClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly userAgent: string;

  /** Mirrors the server's view of the window so we can stop before it does. */
  private remaining = Number.POSITIVE_INFINITY;
  private resetAt = 0;
  // Keep explicit 429s separate from advisory remaining counts. A slower
  // successful response from another request must not clear this deadline.
  private limitedUntil = 0;
  constructor(options: ModrinthOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/+$/, '');
    this.userAgent = options.userAgent ?? modrinthUserAgent();
  }

  private noteHeaders(response: Response): void {
    const now = Date.now();
    const remaining = Number(response.headers.get('x-ratelimit-remaining') ?? NaN);
    if (Number.isFinite(remaining)) this.remaining = remaining;

    const reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
    // Documented as seconds until the window rolls over, not an absolute timestamp.
    if (Number.isFinite(reset) && reset >= 0) {
      this.resetAt = now + Math.min(reset * 1000, MAX_RATE_LIMIT_WAIT_MS);
    }
    if (response.status === 429) {
      const resetMs = Number.isFinite(reset) && reset > 0 ? this.resetAt - now : 0;
      this.limitedUntil = Math.max(
        this.limitedUntil,
        now + Math.max(resetMs, retryDelayMs(response.headers, now)),
      );
    }
  }

  private checkLimit(): void {
    const delayMs = this.limitedUntil - Date.now();
    if (delayMs > 0) throw upstreamError(429, delayMs);
  }

  /** A caller can abandon a wait without releasing any other caller's budget. */
  private async awaitBudget(signal: AbortSignal): Promise<void> {
    this.checkLimit();
    const delayMs = this.resetAt - Date.now();
    if (this.remaining > RATE_LIMIT_RESERVE || delayMs <= 0) return;
    if (delayMs >= REQUEST_TIMEOUT_MS) {
      throw upstreamError(429, delayMs);
    }
    await sleep(delayMs, signal);
    this.checkLimit();
  }

  /** Pack and individual release metadata are parsed in Rust. */
  async getBytes(
    path: string,
    params: URLSearchParams | null,
    maxBytes: number,
    signal?: AbortSignal,
    beforeSend?: (signal: AbortSignal) => Promise<void>,
  ): Promise<Buffer> {
    const query = params && [...params.keys()].length > 0 ? `?${params.toString()}` : '';
    const url = `${this.baseUrl}${path}${query}`;

    return retry(
      async () => {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        try {
          await this.awaitBudget(combined);
          if (beforeSend) await beforeSend(combined);
          combined.throwIfAborted();
          const response = await this.fetchImpl(url, {
            ...(beforeSend && { redirect: 'error' as const }),
            method: 'GET',
            headers: { accept: 'application/json', 'user-agent': this.userAgent },
            signal: combined,
          });
          this.noteHeaders(response);
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw upstreamError(response.status, this.limitedUntil - Date.now());
          }
          return await readBoundedBody(
            response,
            maxBytes,
            () =>
              new PlatterError('service_unavailable', 'Modrinth returned too much data.', {
                retryable: false,
              }),
          );
        } catch (error) {
          // The caller's own abort must not be laundered into a retryable upstream failure.
          if (signal?.aborted || error instanceof PlatterError) throw error;
          throw new PlatterError('service_unavailable', 'Modrinth could not be reached.', {
            retryable: true,
            cause: error,
          });
        }
      },
      { attempts: 3, baseMs: 400, maxMs: 4000, ...(signal ? { signal } : {}) },
    );
  }

  async get<T>(
    path: string,
    params: URLSearchParams | null,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
    maxBytes = 16 * 1024 * 1024,
  ): Promise<T> {
    return withModrinthCatalog(async () => {
      const bytes = await this.getBytes(path, params, maxBytes, signal);
      let body: unknown;
      try {
        body = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new PlatterError('service_unavailable', 'Modrinth returned invalid JSON.', {
          retryable: false,
        });
      }
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        // Their contract changed, not ours. Not retryable — the next attempt returns the same
        // shape — and never `internal_error`, which would point an operator at Platter's logs.
        throw new PlatterError(
          'service_unavailable',
          'Modrinth returned data Platter could not read.',
          {
            retryable: false,
            cause: parsed.error,
          },
        );
      }
      return parsed.data;
    }, signal);
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/** Modrinth loader tags that mean "this project is a server plugin". */
const PLUGIN_LOADER_TAGS = new Set(['bukkit', 'spigot', 'paper', 'purpur', 'folia']);

/** Modrinth loader tags that mean "this project is a mod". */
const MOD_LOADER_TAGS = new Set(['fabric', 'forge', 'neoforge', 'quilt', 'rift', 'liteloader']);

/**
 * Modrinth's facet grammar: the outer array is ANDed, each inner array is ORed. So
 * `[["categories:fabric","categories:quilt"],["versions:1.21"]]` reads "fabric or quilt, and
 * 1.21" — which is exactly the shape a server's accepted-loader list needs.
 */
function buildFacets(query: ModSearchQuery): string[][] {
  const facets: string[][] = [];
  if (query.loaders.length > 0) {
    facets.push(query.loaders.map((loader) => `categories:${loader}`));
  }
  if (query.gameVersion) facets.push([`versions:${query.gameVersion}`]);
  if (query.categories.length > 0) {
    facets.push(query.categories.map((category) => `categories:${category}`));
  }
  if (query.projectType) {
    // v2 supports the plugin search facet even when a matching plugin's
    // wire type is 'mod'. Hybrids load both families, so OR their facets.
    const types = new Set<string>([query.projectType]);
    const loaders = new Set(query.loaders);
    const acceptsPlugins = [...PLUGIN_LOADER_TAGS].some((tag) => loaders.has(tag));
    const acceptsMods = [...MOD_LOADER_TAGS].some((tag) => loaders.has(tag));
    if (acceptsPlugins && acceptsMods) {
      types.add('mod');
      types.add('plugin');
    }
    facets.push([...types].map((type) => `project_type:${type}`));
  }
  if (query.serverSideOnly) {
    facets.push(['server_side:required', 'server_side:optional']);
  }
  return facets;
}

// Both catalogues spend the same upstream allowance. Initialise after dotenv has loaded.
let sharedClient: ModrinthClient | undefined;
export function modrinthClient(): ModrinthClient {
  return (sharedClient ??= new ModrinthClient());
}

export function createModrinthProvider(options?: ModrinthOptions): ModProvider {
  const client = options ? new ModrinthClient(options) : modrinthClient();

  /**
   * The project endpoint returns a team id, not an author. The approval UI needs a name, so
   * the owning member is fetched alongside it — and a failure there degrades to `null` rather
   * than failing the whole lookup, because "who wrote it" is not worth a 502.
   */
  async function fetchAuthor(ref: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const members = await client.get(
        `/project/${encodeURIComponent(ref)}/members`,
        null,
        boundedList(1024).pipe(z.array(memberSchema)),
        signal,
        MAX_TEAM_BYTES,
      );
      const owner = members.find((member) => member.role.toLowerCase() === 'owner') ?? members[0];
      if (!owner) return null;
      return nullish(owner.user.name) ?? nullish(owner.user.username);
    } catch {
      return null;
    }
  }

  // All service and dependency lookups use the ID from getProject. Resolve
  // a direct slug caller separately, before acquiring the release slot.
  async function projectId(ref: string | null, signal?: AbortSignal) {
    if (ref === null || MODRINTH_ID.test(ref)) return ref;
    if (!/^[a-z0-9_.-]{1,128}$/i.test(ref) || ref === '.' || ref === '..')
      throw new PlatterError('bad_request', 'Choose a Modrinth project ID or slug.');
    const project = await client.get(
      `/project/${encodeURIComponent(ref)}`,
      null,
      z.object({ id: z.string().regex(MODRINTH_ID), slug: z.string() }),
      signal,
      MAX_PROJECT_BYTES,
    );
    if (project.slug.toLowerCase() !== ref.toLowerCase())
      throw new PlatterError('conflict', 'Modrinth returned a different project.');
    return project.id;
  }

  async function versionsFor(
    ref: string | null,
    versionId: string | null,
    filter: ModVersionFilter,
    signal?: AbortSignal,
  ): Promise<ModVersion[]> {
    const id = await projectId(ref, signal);
    const limit = Math.min(filter.limit ?? MAX_VERSIONS, MAX_VERSIONS);
    if (limit <= 0) return [];
    const params = new URLSearchParams();
    if (filter.loaders?.length) params.set('loaders', JSON.stringify(filter.loaders));
    if (filter.gameVersion) params.set('game_versions', JSON.stringify([filter.gameVersion]));
    const controls = JSON.stringify({
      projectId: id,
      versionId,
      installedVersionId: filter.installedVersionId ?? null,
      gameVersion: filter.gameVersion ?? null,
      loaders: filter.loaders ?? [],
      limit,
    });
    return withModrinthCatalog(async () => {
      // The registry constructs providers. Read its wire schema only after
      // initialization, without an import cycle at module load.
      const { modVersionSchema } = await import('./registry.js');
      const raw = await client.getBytes(
        versionId === null ? `/project/${id}/version` : `/version/${versionId}`,
        params,
        16 * 1024 * 1024,
        signal,
      );
      return runNative(
        'platter-modpacks',
        ['{"op":"modVersions","filter":', controls, ',"response":', raw, '}'],
        z.array(modVersionSchema).max(limit),
        { timeoutMs: 5000, maxBuffer: 8 * 1024 * 1024, signal },
      );
    }, signal);
  }

  return {
    source: 'modrinth',

    async search(query, signal): Promise<ModSearchResult> {
      const params = new URLSearchParams();
      if (query.query) params.set('query', query.query);
      const facets = buildFacets(query);
      if (facets.length > 0) params.set('facets', JSON.stringify(facets));
      const limit = Math.min(query.limit, MAX_SEARCH_LIMIT);
      params.set('limit', String(limit));
      params.set('offset', String(query.offset));

      const response = await client.get(
        '/search',
        params,
        searchResponseSchema(limit),
        signal,
        MAX_SEARCH_BYTES,
      );
      return {
        hits: response.hits.map(toSummary),
        total: Math.max(0, Math.trunc(response.total_hits)),
        offset: query.offset,
        limit: query.limit,
      };
    },

    async getProject(ref, signal): Promise<ModDetail> {
      const [project, author] = await Promise.all([
        client.get(
          `/project/${encodeURIComponent(ref)}`,
          null,
          projectSchema,
          signal,
          MAX_PROJECT_BYTES,
        ),
        fetchAuthor(ref, signal),
      ]);
      return toDetail(project, author);
    },

    listVersions(ref, filter, signal) {
      return versionsFor(ref, null, filter, signal);
    },

    async getVersion(versionRef, projectRef, signal): Promise<ModVersion> {
      if (!MODRINTH_ID.test(versionRef))
        throw new PlatterError('not_found', 'Choose a Modrinth version ID.');
      const [version] = await versionsFor(projectRef, versionRef, { limit: 1 }, signal);
      if (!version)
        throw new PlatterError('not_found', 'That Modrinth version has no downloadable file.');
      return version;
    },
  };
}
