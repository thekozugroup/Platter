import { z } from 'zod';
import { idSchema, isoDateSchema } from './common.js';

/** A bounded snapshot of one game container. Text comes from the panel's
 * guidance catalog. Log contents, paths and process arguments stay private. */
export const serverDiagnosticsSchema = z.object({
  serverId: idSchema,
  checkedAt: isoDateSchema,
  state: z.enum(['available', 'empty', 'no_container', 'unavailable']),
  linesRead: z.number().int().min(0).max(500),
  /** Some output was unavailable, wrapped or too long for classification. */
  partial: z.boolean(),
  container: z
    .object({
      running: z.boolean(),
      startedAt: isoDateSchema.nullable(),
      finishedAt: isoDateSchema.nullable(),
      exitCode: z.number().int().nullable(),
      oomKilled: z.boolean(),
    })
    .nullable(),
  findings: z
    .array(
      z.object({
        code: z.string().min(1).max(64),
        title: z.string().min(1).max(100),
        detail: z.string().min(1).max(500),
        timestamp: isoDateSchema,
        stream: z.enum(['stdout', 'stderr']),
      }),
    )
    .max(16),
});
export type ServerDiagnostics = z.infer<typeof serverDiagnosticsSchema>;
