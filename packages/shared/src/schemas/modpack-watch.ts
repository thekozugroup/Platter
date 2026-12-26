import { z } from 'zod';
import { idSchema, isoDateSchema } from './common.js';
import {
  modpackProjectIdSchema,
  modpackUpdateSummarySchema,
  modpackVersionIdSchema,
  modpackVersionSchema,
} from './modpack.js';

/** Background consent is for one exact release and target, never a URL or moving alias. */
export const modpackWatchPinSchema = z.strictObject({
  projectId: modpackProjectIdSchema,
  versionId: modpackVersionIdSchema,
  gameVersion: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/),
  loader: modpackVersionSchema.shape.loaders.element,
});
export type ModpackWatchPin = z.infer<typeof modpackWatchPinSchema>;

const revision = z.uuid().nullable();

export const modpackWatchSchema = z.object({
  serverId: idSchema,
  state: z.enum(['off', 'on', 'paused', 'unsupported']),
  pin: modpackWatchPinSchema.nullable(),
  revision,
  nextCheckAt: isoDateSchema.nullable(),
  checkedAt: isoDateSchema.nullable(),
  status: z.enum(['ok', 'unknown', 'incompatible', 'failed']).nullable(),
  summary: modpackUpdateSummarySchema.nullable(),
});
export type ModpackWatch = z.infer<typeof modpackWatchSchema>;

/** No pack identifiers, registry labels or settings on a polled server list. */
export const modpackWatchBadgeSchema = z.object({
  status: z.enum(['waiting', 'current', 'update', 'failed', 'unknown', 'incompatible', 'paused']),
  checkedAt: isoDateSchema.nullable(),
});
export type ModpackWatchBadge = z.infer<typeof modpackWatchBadgeSchema>;

export function watchBadge(watch: ModpackWatch): ModpackWatchBadge | null {
  if (watch.state === 'paused') return { status: 'paused', checkedAt: null };
  if (watch.state !== 'on') return null;
  if (watch.status === null) return { status: 'waiting', checkedAt: null };
  const checkedAt = watch.checkedAt;
  if (watch.status !== 'ok') return { status: watch.status, checkedAt };
  if (!checkedAt || !watch.summary?.current) return { status: 'failed', checkedAt };
  return { status: watch.summary.update ? 'update' : 'current', checkedAt };
}

export const setModpackWatchRequestSchema = z.discriminatedUnion('enabled', [
  z.strictObject({
    enabled: z.literal(true),
    expectedRevision: revision,
    pin: modpackWatchPinSchema,
  }),
  z.strictObject({ enabled: z.literal(false), expectedRevision: revision }),
]);
export type SetModpackWatchRequest = z.infer<typeof setModpackWatchRequestSchema>;
