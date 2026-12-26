import { z } from 'zod';
import { BACKUP_STATUSES, SCHEDULE_ACTIONS } from '../domain.js';
import { idSchema, isoDateSchema } from './common.js';
import { modpackProjectIdSchema, modpackVersionIdSchema } from './modpack.js';

export const backupModpackSchema = z.object({
  project: modpackProjectIdSchema,
  version: modpackVersionIdSchema,
});

export const backupSchema = z.object({
  id: idSchema,
  serverId: idSchema,
  name: z.string(),
  status: z.enum(BACKUP_STATUSES),
  sizeBytes: z.number().int().nullable(),
  /** SHA-256 of the archive, verified before any restore. */
  checksum: z.string().nullable(),
  /** Configured when the snapshot started. Restoring files does not change this server setting. */
  configuredModpack: backupModpackSchema.nullable().optional(),
  /** True for backups created by a schedule rather than by hand. */
  automatic: z.boolean(),
  /** Locked backups are exempt from rotation and cannot be deleted until unlocked. */
  locked: z.boolean(),
  error: z.string().nullable(),
  createdById: idSchema.nullable(),
  createdAt: isoDateSchema,
  completedAt: isoDateSchema.nullable(),
  /** Last confirmed file restore from this archive. Older backups may have no record. */
  lastRestoredAt: isoDateSchema.nullable().optional(),
});
export type Backup = z.infer<typeof backupSchema>;

/** A read-only check at one instant. Counts expanded files and directories. */
export const backupVerificationSchema = z.object({
  bytes: z.number().int().nonnegative().safe(),
  entries: z.number().int().nonnegative().safe(),
  verifiedAt: isoDateSchema,
});
export type BackupVerification = z.infer<typeof backupVerificationSchema>;

// Directory metadata only. A successful check does not verify contents or
// establish ownership of an archive the panel did not record.
export const backupStorageIdSchema = z.string().regex(/^bak_[a-zA-Z0-9_-]{1,60}$/);
const storageBytes = z.number().int().nonnegative().safe().nullable();
export const backupStorageSchema = z.object({
  checkedAt: isoDateSchema,
  /** False if the scan or report reached a bound or storage changed during inspection. */
  complete: z.boolean(),
  /** Number of completed backup records checked for a published archive. */
  checkedBackups: z.number().int().nonnegative().safe(),
  /** Recognized regular files, including staged files. A lower bound if incomplete. */
  recognizedFiles: z.number().int().nonnegative().safe(),
  issues: z
    .array(
      z.object({
        backupId: backupStorageIdSchema,
        file: z.enum(['archive', 'partial']),
        reason: z.enum([
          'missing',
          'size_mismatch',
          'unsafe',
          'partial',
          'unconfirmed',
          'untracked',
        ]),
        sizeBytes: storageBytes,
        expectedSizeBytes: storageBytes,
      }),
    )
    .max(128),
});
export type BackupStorage = z.infer<typeof backupStorageSchema>;

export const createBackupRequestSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  /** Glob patterns excluded from the archive, on top of the blueprint's defaults. */
  ignore: z.array(z.string().max(200)).max(50).default([]),
  locked: z.boolean().default(false),
});
export type CreateBackupRequest = z.infer<typeof createBackupRequestSchema>;

export const restoreBackupRequestSchema = z.object({
  /** Wipe the data volume first. Off by default: merging is the safer surprise. */
  truncate: z.boolean().default(false),
});

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

/** Five-field cron, minute precision. Validated properly server-side by the cron parser. */
export const cronExpressionSchema = z
  .string()
  .min(9)
  .max(120)
  .regex(/^[\d*/,\-\s?LW#]+$/, 'That does not look like a cron expression');

export const scheduleSchema = z.object({
  /** Definition token for conditional writes. Unchanged by automatic runs. */
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  id: idSchema,
  serverId: idSchema,
  name: z.string(),
  cron: z.string(),
  timezone: z.string(),
  action: z.enum(SCHEDULE_ACTIONS),
  /** Console command for the `command` action. */
  payload: z.string().nullable(),
  enabled: z.boolean(),
  /** Skip this run if the server is offline, instead of waking it. */
  onlyWhenOnline: z.boolean(),
  lastRunAt: isoDateSchema.nullable(),
  lastRunStatus: z.enum(['running', 'success', 'failed', 'skipped', 'unknown']).nullable(),
  lastRunError: z.string().nullable(),
  nextRunAt: isoDateSchema.nullable(),
  createdAt: isoDateSchema,
});
export type Schedule = z.infer<typeof scheduleSchema>;

// Only fixed scheduler explanations are safe on the wire. Match legacy
// interrupted runs by their exact messages, never arbitrary game output.
export const SCHEDULE_RUN_REASONS = {
  interrupted:
    'Run interrupted by a restart. The outcome is unknown. Check the server before retrying.',
  unconfirmed: 'The run ended without a confirmed result. Check the server before retrying.',
  // Matches platter-storage's SAVE_CHANGED. Only the exact public reason may
  // be shown to a schedule reader without access to the backup or its errors.
  backupChanged: 'Server files changed while archiving. Stop the game and retry the archive.',
  backupFailed:
    'Backup failed before the scheduler recorded the result. Check Backups before retrying.',
  stopping: 'Platter is shutting down.',
  offline: 'The server was offline.',
  busy: 'A backup or scheduled power action is already running for this server.',
} as const;

export function isUnknownRun(row: { lastRunStatus: string | null; lastRunError: string | null }) {
  return (
    row.lastRunStatus === 'unknown' ||
    (row.lastRunStatus === 'failed' &&
      (row.lastRunError === SCHEDULE_RUN_REASONS.interrupted ||
        row.lastRunError === SCHEDULE_RUN_REASONS.unconfirmed))
  );
}

/** A manual repeat acknowledges the exact uncertain occurrence shown to
 * the operator. A legacy row can lack a timestamp. Omission never confirms. */
export const runScheduleRequestSchema = z
  .object({
    confirmUnknownAt: isoDateSchema.nullable().optional(),
  })
  .strict()
  .nullish();

export const createScheduleRequestSchema = z
  .object({
    name: z.string().min(1).max(64),
    cron: cronExpressionSchema,
    timezone: z.string().min(1).max(64).default('UTC'),
    action: z.enum(SCHEDULE_ACTIONS),
    payload: z.string().max(500).nullable().default(null),
    enabled: z.boolean().default(true),
    onlyWhenOnline: z.boolean().default(true),
  })
  .superRefine((schedule, ctx) => {
    if (schedule.action === 'command' && !schedule.payload?.trim()) {
      ctx.addIssue({
        code: 'custom',
        message: 'Enter the command to run',
        path: ['payload'],
      });
    }
  });
export type CreateScheduleRequest = z.infer<typeof createScheduleRequestSchema>;

export const updateScheduleRequestSchema = z
  .object({
    name: z.string().min(1).max(64).optional(),
    cron: cronExpressionSchema.optional(),
    timezone: z.string().min(1).max(64).optional(),
    action: z.enum(SCHEDULE_ACTIONS).optional(),
    payload: z.string().max(500).nullable().optional(),
    enabled: z.boolean().optional(),
    onlyWhenOnline: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');
