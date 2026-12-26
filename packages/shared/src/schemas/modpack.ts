import { z } from 'zod';
import { idSchema, isoDateSchema } from './common.js';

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

/** Stable failure categories for optional checks, independent of upstream text. */
export const modpackCheckProblemSchema = z.enum([
  'metadata',
  'index',
  'integrity',
  'limits',
  'overrides',
  'scratch',
]);
export type ModpackCheckProblem = z.infer<typeof modpackCheckProblemSchema>;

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
  /** Whether the registry supplied a verifiable direct download. Older panels omit it. */
  fileChecksAvailable: z.boolean().optional(),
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

/** Registry-authored plain text. Never render as HTML or resolve embedded assets. */
export const modpackReleaseNoteSchema = z.object({
  id: modpackVersionIdSchema,
  text: z.string().min(1).max(4096).nullable(),
  truncated: z.boolean(),
  /** Stable builds strictly between the configured release and this one, even outside the list. */
  intervening: z.number().int().nonnegative().nullable(),
});
export type ModpackReleaseNote = z.infer<typeof modpackReleaseNoteSchema>;

export const modpackDetailSchema = z.object({
  project: modrinthPackSchema,
  versions: z.array(modpackVersionSchema).max(200),
  /** Opt in on a server's version check. Rows follow the same order as versions. */
  releaseNotes: z.array(modpackReleaseNoteSchema).max(200).optional(),
  /** Configured pin. Old servers tracking latest can have no known current release. */
  current: modpackVersionSchema.nullable(),
  /** A strictly newer stable release compatible with the configured game and loader. */
  update: modpackVersionSchema.nullable(),
});
export type ModpackDetail = z.infer<typeof modpackDetailSchema>;

const releaseSummary = modpackVersionSchema.pick({ id: true, versionNumber: true });
export const modpackUpdateSummarySchema = z.object({
  project: modrinthPackSchema.pick({ id: true, title: true }),
  current: releaseSummary.nullable(),
  update: releaseSummary.nullable(),
});
export type ModpackUpdateSummary = z.infer<typeof modpackUpdateSummarySchema>;

/** One page, one public Modrinth project. Servers are looked up afresh. */
export const modpackUpdateBatchRequestSchema = z.strictObject({
  serverIds: z
    .array(idSchema)
    .min(2)
    .max(24)
    .refine((ids) => new Set(ids).size === ids.length, 'Choose each server once.'),
});

const labels = modpackUpdateSummarySchema.shape;
const batchItem = z.discriminatedUnion('status', [
  z.object({
    serverId: idSchema,
    status: z.literal('ok'),
    summary: z.object({ project: labels.project, current: releaseSummary, update: labels.update }),
  }),
  z.object({
    serverId: idSchema,
    status: z.literal('unknown'),
    summary: z.object({ project: labels.project, current: z.null(), update: z.null() }),
  }),
  z.object({
    serverId: idSchema,
    status: z.enum(['unavailable', 'incompatible']),
    summary: z.null(),
  }),
]);

export const modpackUpdateBatchResponseSchema = z.object({
  results: z.array(batchItem).min(2).max(24),
});
export type ModpackUpdateBatchResponse = z.infer<typeof modpackUpdateBatchResponseSchema>;

export const pinModpackRequestSchema = z.strictObject({
  projectId: modpackProjectIdSchema,
  versionId: modpackVersionIdSchema,
  /** The exact value the operator reviewed, or null for an unpinned legacy server. */
  expectedVersion: z.string().min(1).max(64).nullable(),
  gameVersion: gameVersionSchema.optional(),
  loader: loaderSchema.optional(),
});
export type PinModpackRequest = z.infer<typeof pinModpackRequestSchema>;

/** A comparison is optional. It never raises the limit on a normal catalogue lookup. */
export const MAX_PACK_COMPARISON_BYTES = 256 * 1024 * 1024;
const archiveSize = z.number().int().min(1).max(MAX_PACK_COMPARISON_BYTES);
export const compareModpackRequestSchema = z.strictObject({
  projectId: modpackProjectIdSchema,
  expectedVersion: modpackVersionIdSchema,
  versionId: modpackVersionIdSchema,
  gameVersion: gameVersionSchema,
  loader: loaderSchema,
  // Confirm the transfer the operator saw, even if the catalogue has since changed.
  currentSize: archiveSize,
  targetSize: archiveSize,
  /** Only an explicit opt-in may read the server's bundled config paths. */
  checkLocalConfig: z.boolean().optional(),
});
export type CompareModpackRequest = z.infer<typeof compareModpackRequestSchema>;

const fileCount = z.number().int().min(0).max(4096);
const serverIndex = z.object({
  required: fileCount,
  optional: fileCount,
  bytes: z.number().int().nonnegative(),
});
const fileChanges = z.object({
  count: fileCount,
  paths: z.array(z.string().min(1).max(1024)).max(30),
});
const changes = {
  added: fileChanges,
  removed: fileChanges,
  changed: fileChanges,
  unchanged: fileCount,
};
const bundledFiles = z.object({
  count: fileCount,
  bytes: z.number().int().nonnegative().max(MAX_PACK_COMPARISON_BYTES),
});
const loaderVersion = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.+-]+$/)
  .nullable();
const configCount = z.number().int().min(0).max(512);
const configFinding = z.object({
  count: configCount,
  paths: z.array(z.string().min(1).max(352)).max(30),
});
export const modpackConfigCheckSchema = z.object({
  checkedAt: isoDateSchema,
  complete: z.boolean(),
  hashedBytes: z
    .number()
    .int()
    .min(0)
    .max(2 * MAX_PACK_COMPARISON_BYTES),
  omitted: z.number().int().min(0).max(8192),
  matchedTarget: configCount,
  matchedCurrent: configCount,
  pending: configCount,
  missing: configFinding,
  conflicts: configFinding,
  modified: configFinding,
  removedModified: configFinding,
  unsafe: configFinding,
  unchecked: configFinding,
});
export type ModpackConfigCheck = z.infer<typeof modpackConfigCheckSchema>;

export const modpackComparisonSchema = z.object({
  current: serverIndex,
  target: serverIndex,
  ...changes,
  // Archive hints only. No installed files or server settings are read.
  reusedJars: fileChanges.optional(),
  serverProperties: z.enum(['supplied', 'changed', 'removed', 'unavailable']).nullable().optional(),
  // Absent for archive-only comparisons. Null means the separate disk
  // check was requested but could not be performed safely.
  localConfig: modpackConfigCheckSchema.nullable().optional(),
  // Earlier workers returned only the index. A null override report is
  // unavailable, which is distinct from a complete report with no changes.
  loaderVersions: z.object({ current: loaderVersion, target: loaderVersion }).optional(),
  overrides: z
    .object({
      current: bundledFiles,
      target: bundledFiles,
      ...changes,
    })
    .nullable()
    .optional(),
});
export type ModpackComparison = z.infer<typeof modpackComparisonSchema>;

/** Compare the configured release. The caller never supplies a filesystem path. */
export const checkModpackFilesRequestSchema = compareModpackRequestSchema
  .omit({ versionId: true, targetSize: true, checkLocalConfig: true })
  .extend({
    /** Also list direct local JAR names absent from the pack. Never read their contents. */
    includeExtraJars: z.boolean().optional(),
  });
export type CheckModpackFilesRequest = z.infer<typeof checkModpackFilesRequestSchema>;

const excludedCount = z.number().int().min(0).max(8192);
/** One explicitly selected archive. No server or file path exists yet. */
export const previewModpackRequestSchema = z.strictObject({
  versionId: modpackVersionIdSchema,
  gameVersion: gameVersionSchema,
  loader: loaderSchema,
  size: archiveSize,
});
export type PreviewModpackRequest = z.infer<typeof previewModpackRequestSchema>;

const previewTotals = z.object({
  count: fileCount,
  bytes: z.number().int().nonnegative().safe(),
});
export const directModPathSchema = z
  .string()
  .min(10)
  .max(205)
  .regex(
    /^mods\/(?!\.)[^/\\:\p{Cc}\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]+\.[Jj][Aa][Rr]$/u,
  );
export const modpackPreviewContentsSchema = z
  .object({
    loaderVersion,
    required: previewTotals,
    optional: previewTotals,
    clientOnly: excludedCount,
    requiredMods: z.object({ count: fileCount, paths: z.array(directModPathSchema).max(30) }),
    overrides: bundledFiles.nullable(),
  })
  .refine(({ required, optional, clientOnly, requiredMods }) => {
    const total = required.count + optional.count;
    return (
      total <= 4096 &&
      total + clientOnly <= 8192 &&
      Number.isSafeInteger(required.bytes + optional.bytes) &&
      requiredMods.count <= required.count &&
      requiredMods.paths.length === Math.min(30, requiredMods.count) &&
      new Set(requiredMods.paths).size === requiredMods.paths.length
    );
  }, 'Inconsistent pack preview.');

export const modpackPreviewSchema = modpackPreviewContentsSchema.safeExtend({
  projectId: modpackProjectIdSchema,
  ...previewModpackRequestSchema.shape,
});
export type ModpackPreview = z.infer<typeof modpackPreviewSchema>;

export const excludedModpackFilesSchema = z.object({
  optional: excludedCount,
  clientOnly: excludedCount,
  other: excludedCount,
  unverifiable: excludedCount,
  overridden: excludedCount,
});

/** The most recent panel boot recorded for this pin. Only the loader
 * comparison refers to the currently running game. */
export const modpackBootSchema = z
  .object({
    state: z.enum(['staged', 'attempted', 'ready', 'unknown']),
    attemptedAt: isoDateSchema.nullable(),
    readyAt: isoDateSchema.nullable(),
    /** Compared with the attempted Java choice, heap override and memory limit. */
    settingsChanged: z.boolean().nullable(),
    loader: z.enum(['same', 'different', 'unavailable']),
  })
  .refine((boot) => {
    if (boot.state === 'staged' || boot.state === 'unknown')
      return (
        boot.attemptedAt === null &&
        boot.readyAt === null &&
        boot.settingsChanged === null &&
        boot.loader === 'unavailable'
      );
    if (!boot.attemptedAt || boot.settingsChanged === null) return false;
    if (boot.state === 'attempted') return boot.readyAt === null && boot.loader === 'unavailable';
    return !!boot.readyAt && Date.parse(boot.readyAt) >= Date.parse(boot.attemptedAt);
  }, 'Inconsistent startup record.');
export type ModpackBoot = z.infer<typeof modpackBootSchema>;

export const modpackFileCheckSchema = z.object({
  boot: modpackBootSchema.optional(),
  projectId: modpackProjectIdSchema,
  versionId: modpackVersionIdSchema,
  checkedAt: isoDateSchema,
  /** Local installer metadata is advisory. It cannot establish that the game started. */
  installerRecord: z.enum(['same', 'different', 'missing', 'unavailable']).optional(),
  /** All eligible required JARs were inspected and none had to be excluded. */
  complete: z.boolean(),
  /** Required direct JARs eligible for an exact hash check, excluding the categories below. */
  expected: fileCount,
  matched: fileCount,
  hashedBytes: z.number().int().nonnegative().safe(),
  missing: fileChanges,
  changed: fileChanges,
  unsafe: fileChanges,
  unchecked: fileChanges,
  /** Optional filename comparison, independent of the required-file hashes.
   * Null means unavailable. A partial count is a lower bound. */
  extraJars: z
    .object({
      count: excludedCount,
      paths: z.array(directModPathSchema).max(30),
      complete: z.boolean(),
    })
    .refine(
      ({ count, paths }) =>
        paths.length === Math.min(count, 30) && new Set(paths).size === paths.length,
    )
    .nullish(),
  excluded: excludedModpackFilesSchema,
});
export type ModpackFileCheck = z.infer<typeof modpackFileCheckSchema>;
