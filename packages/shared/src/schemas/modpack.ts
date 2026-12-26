import { z } from 'zod';
import { isoDateSchema } from './common.js';

/** The image resolves an eight-character ID exactly. Other strings are version labels. */
export const modpackVersionIdSchema = z.string().regex(/^[a-zA-Z0-9]{8}$/);
export const modpackProjectIdSchema = modpackVersionIdSchema;
export const modpackProjectRefSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,128}$/)
  .refine((ref) => ref !== '.' && ref !== '..', 'Choose a Modrinth project ID or slug.');

/** Accept public project/release links, never a destination for an HTTP request. */
export function parseModrinthReference(raw: string): { ref: string; version?: string } | null {
  const value = raw.trim();
  if (!value || value.length > 400) return null;
  const direct = modpackProjectRefSchema.safeParse(value);
  if (direct.success) return { ref: direct.data };
  // Inspect the original path so dot segments and alternate hosts cannot be normalized away.
  const match =
    /^https:\/\/(?:www\.)?modrinth\.com\/(?:modpack|project)\/([^/?#]+)(?:\/versions|\/version\/([^/?#]+))?\/?(?:[?#].*)?$/i.exec(
      value,
    );
  if (!match) return null;
  const project = modpackProjectRefSchema.safeParse(match[1]);
  if (!project.success) return null;
  if (!match[2]) return { ref: project.data };
  try {
    const version = decodeURIComponent(match[2]);
    if (version === '.' || version === '..' || !/^[a-zA-Z0-9_.+-]{1,64}$/.test(version))
      return null;
    return { ref: project.data, version };
  } catch {
    return null;
  }
}

const loaderSchema = z.enum(['fabric', 'forge', 'neoforge', 'quilt']);
const gameVersionSchema = z.string().min(1).max(64);

export const modrinthPackSchema = z.object({
  id: modpackProjectIdSchema,
  slug: modpackProjectRefSchema,
  title: z.string().min(1),
  description: z.string(),
  iconUrl: z.string().nullable(),
  downloads: z.number().int().nonnegative(),
  url: z.string().regex(/^https:\/\/modrinth\.com\/modpack\/[a-zA-Z0-9_.-]+$/),
  serverSide: z.enum(['required', 'optional']),
});
export type ModrinthPack = z.infer<typeof modrinthPackSchema>;

export const modpackVersionSchema = z.object({
  id: modpackVersionIdSchema,
  name: z.string(),
  versionNumber: z.string(),
  versionType: z.enum(['release', 'beta', 'alpha']),
  datePublished: isoDateSchema,
  gameVersions: z.array(gameVersionSchema).min(1),
  loaders: z.array(loaderSchema).min(1),
  /** Size of the .mrpack manifest archive, not a memory or disk recommendation. */
  size: z.number().int().positive(),
});
export type ModpackVersion = z.infer<typeof modpackVersionSchema>;

export const modpackSearchQuerySchema = z.object({
  q: z.string().trim().max(120).default(''),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  offset: z.coerce.number().int().min(0).max(5000).default(0),
});
export type ModpackSearchQuery = z.infer<typeof modpackSearchQuerySchema>;

export const modpackSearchSchema = z.object({
  hits: z.array(modrinthPackSchema).max(30),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
export type ModpackSearch = z.infer<typeof modpackSearchSchema>;

export const modpackDetailSchema = z.object({
  project: modrinthPackSchema,
  versions: z.array(modpackVersionSchema).max(200),
  /** Configured pin. Old servers tracking latest can have no known current release. */
  current: modpackVersionSchema.nullable(),
  /** A strictly newer stable release compatible with the configured game and loader. */
  update: modpackVersionSchema.nullable(),
});
export type ModpackDetail = z.infer<typeof modpackDetailSchema>;

export const pinModpackRequestSchema = z.strictObject({
  projectId: modpackProjectIdSchema,
  versionId: modpackVersionIdSchema,
  /** The exact value the operator reviewed, or null for an unpinned legacy server. */
  expectedVersion: z.string().min(1).max(64).nullable(),
  gameVersion: gameVersionSchema.optional(),
  loader: loaderSchema.optional(),
});
export type PinModpackRequest = z.infer<typeof pinModpackRequestSchema>;
