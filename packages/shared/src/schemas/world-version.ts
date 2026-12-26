import { z } from 'zod';
import { idSchema, isoDateSchema } from './common.js';

/** Compare stable Java release labels only. The native reader also
 * checks the snapshot bit, save data version and main release series. */
export const minecraftReleaseSchema = z
  .string()
  .regex(/^(?:1|[2-9]\d)\.(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2}))?$/);

const context = {
  serverId: idSchema,
  checkedAt: isoDateSchema,
  targetVersion: minecraftReleaseSchema.nullable(),
};

export const worldVersionSchema = z.discriminatedUnion('status', [
  z.object({
    ...context,
    status: z.literal('known'),
    version: minecraftReleaseSchema,
    dataVersion: z.number().int().positive().max(2_147_483_647),
    /** The save's last writer relative to the configured game, never a safety claim. */
    relation: z.enum(['newer', 'same', 'older', 'unknown']),
  }),
  z.object({
    ...context,
    status: z.enum(['missing', 'ambiguous', 'unsupported', 'unavailable']),
  }),
]);

export type WorldVersion = z.infer<typeof worldVersionSchema>;
