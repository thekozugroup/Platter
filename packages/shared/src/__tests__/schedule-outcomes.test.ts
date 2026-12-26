import { expect, it } from 'vitest';
import {
  isUnknownRun,
  runScheduleRequestSchema,
  scheduleSchema,
  SCHEDULE_RUN_REASONS,
} from '../schemas/backup.js';

it('keeps old schedule outcomes and recognizes only exact legacy interruption messages', () => {
  for (const status of [null, 'running', 'failed', 'skipped', 'success', 'unknown']) {
    expect(scheduleSchema.shape.lastRunStatus.parse(status)).toBe(status);
    expect(isUnknownRun({ lastRunStatus: status, lastRunError: null })).toBe(status === 'unknown');
  }
  for (const message of [SCHEDULE_RUN_REASONS.interrupted, SCHEDULE_RUN_REASONS.unconfirmed]) {
    expect(isUnknownRun({ lastRunStatus: 'failed', lastRunError: message })).toBe(true);
    expect(isUnknownRun({ lastRunStatus: 'failed', lastRunError: message + ' text' })).toBe(false);
    expect(isUnknownRun({ lastRunStatus: 'success', lastRunError: message })).toBe(false);
  }
  expect(scheduleSchema.shape.lastRunStatus.safeParse('running:marker').success).toBe(false);
});

it('distinguishes an ordinary bodyless request from an explicit dated or legacy confirmation', () => {
  for (const body of [
    undefined,
    null,
    {},
    { confirmUnknownAt: null },
    { confirmUnknownAt: '2026-03-08T09:00:00.000Z' },
  ]) {
    expect(runScheduleRequestSchema.parse(body)).toEqual(body);
  }
  for (const body of [
    { confirmUnknownAt: true },
    { confirmUnknownAt: 'yesterday' },
    { confirm: true },
  ]) {
    expect(runScheduleRequestSchema.safeParse(body).success).toBe(false);
  }
});
