import { z } from 'zod';
import { isoDateSchema } from './common.js';

/**
 * File paths are always relative to the server's data volume and are normalised and
 * rejected server-side if they escape it. The schema catches the obvious attempts early
 * so a traversal never reaches the driver.
 */
export const serverPathSchema = z
  .string()
  .max(1024)
  .transform((value) => value.replace(/\\/g, '/'))
  .refine((value) => !value.includes('\0'), 'Invalid path')
  .refine(
    (value) => !value.split('/').includes('..'),
    'Paths cannot traverse outside the server directory',
  );

const revisionSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const fileEntrySchema = z.object({
  name: z.string(),
  /** Path relative to the data volume root, without a leading slash. */
  path: z.string(),
  type: z.enum(['file', 'directory', 'symlink']),
  sizeBytes: z.number().int(),
  /** Unix mode as a four-digit octal string, e.g. `0644`. */
  mode: z.string(),
  modifiedAt: isoDateSchema,
  /** Best-effort MIME type, used to pick an editor or preview. */
  mimeType: z.string().nullable(),
  /** True when the file is small enough and looks like text — i.e. the editor can open it. */
  editable: z.boolean(),
  /** Sent after text saves so the next edit can use the same revision check. */
  sha256: revisionSchema.optional(),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const listFilesQuerySchema = z.object({
  path: serverPathSchema.default(''),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  sort: z.enum(['name', 'size', 'modified']).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
  search: z.string().max(128).optional(),
});
export type ListFilesQuery = z.infer<typeof listFilesQuerySchema>;

export const listFilesResponseSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(fileEntrySchema),
  total: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  unavailable: z.number().int().nonnegative().optional(),
});
export type ListFilesResponse = z.infer<typeof listFilesResponseSchema>;

export const readFileQuerySchema = z.object({
  path: serverPathSchema,
});

export const readFileResponseSchema = z.object({
  path: z.string(),
  content: z.string(),
  sizeBytes: z.number().int(),
  /** True when the file was cut off at the read limit. */
  truncated: z.boolean(),
  /** Full text only. The digest covers the exact bytes on disk. */
  sha256: revisionSchema.optional(),
  editable: z.boolean().optional(),
  mimeType: z.string().nullable(),
});

export type ReadFileResponse = z.infer<typeof readFileResponseSchema>;

export const writeFileRequestSchema = z
  .object({
    path: serverPathSchema,
    // The API enforces the decoded UTF-8 byte limit. String.length counts
    // UTF-16 units and would give different errors for ASCII and Unicode.
    content: z.string(),
    createOnly: z.boolean().optional(),
    /** Only overwrite the revision that was loaded into the editor. */
    ifSha256: revisionSchema.optional(),
  })
  .refine((input) => !input.createOnly || !input.ifSha256, {
    message: 'Choose either a new file or an existing revision.',
  });
export type WriteFileRequest = z.infer<typeof writeFileRequestSchema>;

export const createDirectoryRequestSchema = z.object({
  path: serverPathSchema,
});

export const renameFileRequestSchema = z.object({
  from: serverPathSchema,
  to: serverPathSchema,
});

export const deleteFilesRequestSchema = z.object({
  paths: z.array(serverPathSchema).min(1).max(500),
});

export const compressFilesRequestSchema = z.object({
  paths: z.array(serverPathSchema).min(1).max(500),
  /** Destination archive path; defaults to a timestamped name in the same directory. */
  destination: serverPathSchema.optional(),
});

export const extractArchiveRequestSchema = z.object({
  path: serverPathSchema,
  destination: serverPathSchema.default(''),
});
