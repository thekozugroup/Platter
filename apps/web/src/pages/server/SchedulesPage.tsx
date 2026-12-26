import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useMutationState } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query';
import { StatusCapsule } from '@/components/common/status-pill';
import type { CreateScheduleRequest, Schedule, ScheduleAction } from '@platter/shared';
import {
  cronExpressionSchema,
  isUnknownRun,
  SCHEDULE_RUN_REASONS,
  SCHEDULE_ACTION_PERMISSION,
  type ServerPermission,
} from '@platter/shared';
import { Calendar } from 'pixelarticons/react/Calendar.js';
import { ChevronDown } from 'pixelarticons/react/ChevronDown.js';
import { Clock } from 'pixelarticons/react/Clock.js';
import { MoreVertical } from 'pixelarticons/react/MoreVertical.js';
import { Play } from 'pixelarticons/react/Play.js';
import { EmptyState } from '@/components/common/empty-state';
import { PageBody } from '@/components/layout/page-header';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldGroup, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import {
  type ScheduleTarget,
  useCreateSchedule,
  useDeleteSchedule,
  useRunScheduleNow,
  useSchedules,
  useToggleSchedule,
  useUpdateSchedule,
} from '@/hooks';
import { ApiError } from '@/lib/api-client.js';
import { SECTION_HEADING, useServerScope } from './ServerLayout';
import { AdvancedOnly } from '@/components/common/advanced-disclosure';
import { useAdvancedMode } from '@/lib/advanced-mode';
import { cn } from '@/lib/utils';

/**
 * Scheduled tasks.
 *
 * Nobody should have to read `0 4 * * *` in their head, so this screen never shows a raw cron
 * expression without also showing what it means and when it next fires. The presets are the
 * front door — a nightly restart and a daily backup cover almost everything anyone wants — and
 * the expression itself lives behind a disclosure for the people who came here to write one.
 *
 * The preview is computed in the schedule's own timezone and labelled with it, rather than
 * converted into the reader's local time. Converting would need a full IANA offset table to be
 * correct across a DST boundary, and a preview that is quietly an hour wrong twice a year is
 * worse than one that says plainly which clock it is using. The authoritative next run, once
 * the schedule exists, comes from the API and is shown beside it.
 */

const ACTION =
  'h-auto min-h-11 max-w-full rounded-button px-4 text-subhead font-medium whitespace-normal wrap-anywhere';
const FIELD = 'h-11';
const MAX_CRON_LENGTH = cronExpressionSchema.maxLength ?? 120;

// =======================================================================================
// Cron
// =======================================================================================

interface CronPlan {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  minuteWildcard: boolean;
  hourWildcard: boolean;
  domWildcard: boolean;
  monthWildcard: boolean;
  dowWildcard: boolean;
}

interface ParsedField {
  values: number[];
  wildcard: boolean;
  /** Step of a stepped expression, so a `slash-15` minute field reads as an interval. */
  step: number | null;
}

/**
 * One cron field.
 *
 * Handles the syntax the shared schema's regex allows and that a five-field cron actually
 * uses: `*`, `?`, lists, ranges and steps. Quartz's `L`, `W` and `#` are deliberately not
 * implemented — returning `null` for them is what makes the UI say "no preview" rather than
 * confidently draw the wrong times.
 */
function parseField(raw: string, min: number, max: number): ParsedField | null {
  const field = raw.trim();
  if (field === '') return null;
  if (/[LW#]/i.test(field)) return null;

  const values = new Set<number>();
  let wildcard = false;
  let step: number | null = null;

  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    if (rangePart === undefined) return null;

    let interval = 1;
    if (stepPart !== undefined) {
      interval = Number(stepPart);
      if (!Number.isInteger(interval) || interval < 1) return null;
      step = interval;
    }

    let from: number;
    let to: number;
    if (rangePart === '*' || rangePart === '?') {
      from = min;
      to = max;
      if (stepPart === undefined) wildcard = true;
    } else if (rangePart.includes('-')) {
      const [low, high] = rangePart.split('-');
      from = Number(low);
      to = Number(high);
    } else {
      from = Number(rangePart);
      to = stepPart === undefined ? from : max;
    }

    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    if (from < min || to > max || from > to) return null;

    for (let value = from; value <= to; value += interval) values.add(value);
  }

  if (values.size === 0) return null;
  return { values: [...values].sort((left, right) => left - right), wildcard, step };
}

export function parseCron(expression: string): CronPlan | null {
  if (expression.length > MAX_CRON_LENGTH) return null;
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;

  const [rawMinute, rawHour, rawDom, rawMonth, rawDow] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

  const minute = parseField(rawMinute, 0, 59);
  const hour = parseField(rawHour, 0, 23);
  const dom = parseField(rawDom, 1, 31);
  const month = parseField(rawMonth, 1, 12);
  // Cron accepts both 0 and 7 for Sunday; normalise so the day list has no duplicate.
  const dow = parseField(rawDow, 0, 7);
  if (!minute || !hour || !dom || !month || !dow) return null;

  const daysOfWeek = [...new Set(dow.values.map((day) => (day === 7 ? 0 : day)))].sort(
    (left, right) => left - right,
  );

  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek,
    minuteWildcard: minute.wildcard,
    hourWildcard: hour.wildcard,
    domWildcard: dom.wildcard,
    monthWildcard: month.wildcard,
    dowWildcard: dow.wildcard,
  };
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function joinList(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function ordinal(value: number): string {
  const remainderTen = value % 10;
  const remainderHundred = value % 100;
  if (remainderTen === 1 && remainderHundred !== 11) return `${value}st`;
  if (remainderTen === 2 && remainderHundred !== 12) return `${value}nd`;
  if (remainderTen === 3 && remainderHundred !== 13) return `${value}rd`;
  return `${value}th`;
}

function clock(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Plain English for a five-field cron. Returns `null` when the expression cannot be read. */
export function describeCron(expression: string): string | null {
  const plan = parseCron(expression);
  if (!plan) return null;

  const fields = expression.trim().split(/\s+/);
  const minuteField = fields[0] ?? '';
  const hourField = fields[1] ?? '';

  // -- when in the day
  let time: string;
  if (plan.minuteWildcard && plan.hourWildcard) {
    time = 'Every minute';
  } else if (plan.minuteWildcard) {
    time = `Every minute of ${joinList(plan.hours.map((hour) => `${clock(hour, 0)}–${clock(hour, 59)}`))}`;
  } else if (minuteField.startsWith('*/') && plan.hourWildcard) {
    time = `Every ${minuteField.slice(2)} minutes`;
  } else if (plan.hourWildcard && plan.minutes.length === 1) {
    const minute = plan.minutes[0] ?? 0;
    time =
      minute === 0
        ? 'Every hour on the hour'
        : `At ${minute} ${minute === 1 ? 'minute' : 'minutes'} past every hour`;
  } else if (hourField.startsWith('*/') && plan.minutes.length === 1) {
    time = `Every ${hourField.slice(2)} hours, at ${String(plan.minutes[0] ?? 0).padStart(2, '0')} minutes past`;
  } else {
    const times: string[] = [];
    for (const hour of plan.hours) {
      for (const minute of plan.minutes) times.push(clock(hour, minute));
      if (times.length > 6) break;
    }
    time =
      times.length > 6 ? `At ${times.slice(0, 6).join(', ')} and more` : `At ${joinList(times)}`;
  }

  // -- which days
  const dayParts: string[] = [];
  if (!plan.dowWildcard) {
    dayParts.push(`on ${joinList(plan.daysOfWeek.map((day) => DAY_NAMES[day] ?? String(day)))}`);
  }
  if (!plan.domWildcard) {
    dayParts.push(
      plan.daysOfMonth.length > 6
        ? `on ${plan.daysOfMonth.length} days of the month`
        : `on the ${joinList(plan.daysOfMonth.map(ordinal))}`,
    );
  }
  if (!plan.monthWildcard) {
    dayParts.push(
      `in ${joinList(plan.months.map((month) => MONTH_NAMES[month - 1] ?? String(month)))}`,
    );
  }

  const days = dayParts.length === 0 ? 'every day' : dayParts.join(', ');
  return `${time}, ${days}.`;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** "What time is it right now on that timezone's wall clock?" */
function wallClockNow(timeZone: string): WallClock | null {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());

    const read = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((part) => part.type === type)?.value ?? Number.NaN);

    const value = {
      year: read('year'),
      month: read('month'),
      day: read('day'),
      // `hour12: false` renders midnight as 24 in some engines.
      hour: read('hour') % 24,
      minute: read('minute'),
    };
    return Object.values(value).some(Number.isNaN) ? null : value;
  } catch {
    // An unknown timezone id. The API validates it properly; here it just means no preview.
    return null;
  }
}

/** How far ahead to look before giving up. A February-29th schedule can be nearly four years out. */
const PREVIEW_SEARCH_DAYS = 1500;

/**
 * The next few fire times, as wall-clock strings in the schedule's own timezone.
 *
 * The search walks days rather than minutes, and inside a matching day only the hours and
 * minutes the expression actually allows, so even `0 4 29 2 *` resolves in a few thousand
 * cheap iterations instead of two million.
 */
export function nextCronRuns(expression: string, timeZone: string, count = 3): Date[] {
  const plan = parseCron(expression);
  const now = wallClockNow(timeZone);
  if (!plan || !now) return [];

  // A UTC Date used purely as a carrier for wall-clock arithmetic: reading it back with the
  // `getUTC*` accessors gives exactly the fields that were put in, with no offset applied.
  const cursor = Date.UTC(now.year, now.month - 1, now.day);
  const nowValue = Date.UTC(now.year, now.month - 1, now.day, now.hour, now.minute);

  const results: Date[] = [];
  for (
    let dayOffset = 0;
    dayOffset < PREVIEW_SEARCH_DAYS && results.length < count;
    dayOffset += 1
  ) {
    const day = new Date(cursor + dayOffset * 86_400_000);
    const month = day.getUTCMonth() + 1;
    const dayOfMonth = day.getUTCDate();
    const dayOfWeek = day.getUTCDay();

    if (!plan.months.includes(month)) continue;
    /*
     * Cron's one genuine oddity: when both the day-of-month and the day-of-week fields are
     * restricted, a day matching *either* fires. Treating it as AND is the classic bug that
     * makes `0 0 1 * 1` silently never run.
     */
    const domMatch = plan.domWildcard || plan.daysOfMonth.includes(dayOfMonth);
    const dowMatch = plan.dowWildcard || plan.daysOfWeek.includes(dayOfWeek);
    const dayMatch =
      plan.domWildcard || plan.dowWildcard ? domMatch && dowMatch : domMatch || dowMatch;
    if (!dayMatch) continue;

    for (const hour of plan.hours) {
      for (const minute of plan.minutes) {
        const candidate = Date.UTC(
          day.getUTCFullYear(),
          day.getUTCMonth(),
          dayOfMonth,
          hour,
          minute,
        );
        if (candidate <= nowValue) continue;
        results.push(new Date(candidate));
        if (results.length >= count) break;
      }
      if (results.length >= count) break;
    }
  }

  return results;
}

/** Formats a wall-clock carrier back into text without re-applying an offset. */
function formatWallClock(carrier: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(carrier);
}

// =======================================================================================
// Presets & vocabulary
// =======================================================================================

interface Preset {
  id: string;
  name: string;
  cron: string;
  action: ScheduleAction;
  payload: string | null;
  blurb: string;
}

const PRESETS: readonly Preset[] = [
  {
    id: 'nightly-restart',
    name: 'Nightly restart',
    cron: '0 4 * * *',
    action: 'restart',
    payload: null,
    blurb: 'Clears leaked memory and reloads configuration while no players are online.',
  },
  {
    id: 'daily-backup',
    name: 'Daily backup',
    cron: '30 3 * * *',
    action: 'backup',
    payload: null,
    blurb: 'One archive a night, half an hour before the usual restart slot.',
  },
  {
    id: 'weekly-backup',
    name: 'Weekly backup',
    cron: '0 3 * * 0',
    action: 'backup',
    payload: null,
    blurb: 'Lighter on disk than a daily backup.',
  },
  {
    id: 'hourly-save',
    name: 'Hourly world save',
    cron: '0 * * * *',
    action: 'command',
    payload: 'save-all',
    blurb: 'Flushes chunks to disk, so a crash loses minutes rather than an hour.',
  },
];

const ACTION_LABELS: Record<ScheduleAction, string> = {
  start: 'Start the server',
  stop: 'Stop the server',
  restart: 'Restart the server',
  backup: 'Take a backup',
  command: 'Run a console command',
};

const LAST_RUN = {
  running: { label: 'Running', tone: 'warning' },
  unknown: { label: 'Outcome unknown', tone: 'warning' },
  success: { label: 'Run completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  skipped: { label: 'Skipped', tone: 'neutral' },
} as const;

function runLabel(schedule: Schedule) {
  const status = isUnknownRun(schedule) ? 'unknown' : schedule.lastRunStatus;
  if (!status) return null;
  if (status === 'success') {
    if (schedule.action === 'backup') return 'Backup complete';
    if (schedule.action === 'command') return 'Command sent';
  }
  return LAST_RUN[status].label;
}

const BUSY = SCHEDULE_RUN_REASONS.busy;
const REPEAT = {
  command: {
    title: 'Repeat command?',
    action: 'Send again',
    hint: 'The command may have run. Check the console first.',
  },
  backup: {
    title: 'Back up again?',
    action: 'Back up again',
    hint: 'Check Backups for an archive from this run.',
  },
  restart: {
    title: 'Restart again?',
    action: 'Restart again',
    hint: 'Check the console. Another restart will disconnect players.',
  },
  start: {
    title: 'Start again?',
    action: 'Start again',
    hint: 'Check server status. It may already be online.',
  },
  stop: {
    title: 'Stop again?',
    action: 'Stop again',
    hint: 'Check server status first. You could stop a new session.',
  },
} as const;
const BACKUP_INTERRUPTED = SCHEDULE_RUN_REASONS.backupFailed;

function localDate(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

// Do not echo runtime exceptions, paths or commands in operator-facing failures.
function runHint(schedule: Schedule) {
  if (isUnknownRun(schedule)) return REPEAT[schedule.action].hint;
  if (schedule.lastRunStatus === 'skipped') {
    if (schedule.lastRunError === BUSY) return 'A backup or power action was already running.';
    if (schedule.lastRunError === SCHEDULE_RUN_REASONS.offline) return 'The server was offline.';
    if (schedule.lastRunError === SCHEDULE_RUN_REASONS.stopping)
      return 'Platter was shutting down.';
    return 'Check the server state before running this task again.';
  }
  if (schedule.lastRunStatus !== 'failed') return null;
  if (schedule.action === 'backup' && schedule.lastRunError === SCHEDULE_RUN_REASONS.backupChanged)
    return 'Files changed during the backup. Stop the server before trying again.';
  if (schedule.lastRunError === BACKUP_INTERRUPTED)
    return 'The backup failed. Check Backups before retrying.';
  if (schedule.action === 'backup')
    return 'Check backup storage and recent backups before retrying.';
  if (schedule.action === 'command') return 'Check the command and server console before retrying.';
  return 'Check the server status and console before retrying.';
}

function failureHint(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.status === 409 && cause.message === BUSY)
      return 'Wait for the current backup or power action to finish.';
    if (cause.status === 409 && cause.message === 'This schedule is already running.')
      return 'This schedule is already running.';
    if (cause.status === 409 || cause.status === 404)
      return 'The schedule may have changed. Refresh to check its current status.';
    if (cause.status === 403) return 'Check your access to this action.';
    if (cause.status === 400) return 'Check the action, timing and timezone.';
  }
  return 'Refresh to check the latest status before trying again.';
}

function target({ id, revision }: Schedule): ScheduleTarget {
  return { scheduleId: id, revision };
}

function unchanged(saved: Schedule, row: Schedule | undefined) {
  return (
    row &&
    saved.id === row.id &&
    saved.revision === row.revision &&
    saved.name === row.name &&
    saved.enabled === row.enabled &&
    saved.action === row.action &&
    saved.payload === row.payload &&
    saved.cron === row.cron &&
    saved.timezone === row.timezone &&
    saved.onlyWhenOnline === row.onlyWhenOnline
  );
}

function timeZoneOptions(): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
  const supported = intl.supportedValuesOf?.('timeZone');
  if (supported && supported.length > 0) return [...new Set(['UTC', ...supported])];
  // Older engines: the browser's own zone plus UTC is enough to be useful.
  return [...new Set(['UTC', Intl.DateTimeFormat().resolvedOptions().timeZone])].filter(Boolean);
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// =======================================================================================

interface FormState {
  name: string;
  cron: string;
  timezone: string;
  action: ScheduleAction;
  payload: string;
  enabled: boolean;
  onlyWhenOnline: boolean;
}

function emptyForm(): FormState {
  return {
    name: '',
    cron: '0 4 * * *',
    timezone: localTimeZone(),
    action: 'restart',
    payload: '',
    enabled: true,
    onlyWhenOnline: true,
  };
}

function formFrom(schedule: Schedule): FormState {
  return {
    name: schedule.name,
    cron: schedule.cron,
    timezone: schedule.timezone,
    action: schedule.action,
    payload: schedule.payload ?? '',
    enabled: schedule.enabled,
    onlyWhenOnline: schedule.onlyWhenOnline,
  };
}

function formErrors(form: FormState, savedCron?: string): Record<string, string> {
  const errors: Record<string, string> = {};
  if (form.name.trim().length === 0) errors.name = 'Enter a name.';
  if (form.cron.length > MAX_CRON_LENGTH) {
    errors.cron = `Use at most ${MAX_CRON_LENGTH} characters.`;
  } else if (form.cron.trim().split(/\s+/).length !== 5) {
    errors.cron =
      'A cron expression has five fields. Enter the minute, hour, day, month and weekday.';
  } else if (
    !cronExpressionSchema.safeParse(form.cron.trim()).success ||
    (form.cron !== savedCron && !parseCron(form.cron))
  ) {
    errors.cron = 'Check the timing. Use numbers, asterisks, lists, ranges or steps.';
  }
  if (form.action === 'command' && form.payload.trim().length === 0) {
    errors.payload = 'Enter the command to run.';
  }
  return errors;
}

function toRequest(form: FormState): CreateScheduleRequest {
  return {
    name: form.name.trim(),
    cron: form.cron.trim(),
    timezone: form.timezone,
    action: form.action,
    payload: form.action === 'command' ? form.payload.trim() : null,
    enabled: form.enabled,
    onlyWhenOnline: form.action === 'start' ? false : form.onlyWhenOnline,
  };
}

// =======================================================================================

export function SchedulesPage() {
  const { server, blueprint } = useServerScope();
  const supportsCommands = blueprint?.features.console !== false;
  if (
    !server.permissions.includes('schedules.read') &&
    !server.permissions.includes('schedules.write')
  )
    return (
      <PageBody>
        <p role="status">You need permission to view schedules.</p>
      </PageBody>
    );
  return (
    <ScheduleBoard
      key={server.id + ':' + server.permissions.join(',') + ':' + supportsCommands}
      supportsCommands={supportsCommands}
      serverId={server.id}
      permissions={server.permissions}
    />
  );
}

// Console batches update the surrounding layout. Only schedule data and access
// changes need to refresh this screen or its open form.
const ScheduleBoard = memo(function ScheduleBoard({
  serverId,
  permissions,
  supportsCommands,
}: {
  serverId: string;
  permissions: readonly ServerPermission[];
  supportsCommands: boolean;
}) {
  const canRead = permissions.includes('schedules.read');
  const schedules = useSchedules(serverId, canRead);
  const [refreshing, setRefreshing] = useState(false);
  const create = useCreateSchedule(serverId);
  const update = useUpdateSchedule(serverId);
  const remove = useDeleteSchedule(serverId);
  const canWrite = permissions.includes('schedules.write');
  const allowed = (Object.keys(ACTION_LABELS) as ScheduleAction[]).filter(
    (action) =>
      canWrite &&
      (action !== 'command' || supportsCommands) &&
      permissions.includes(SCHEDULE_ACTION_PERMISSION[action]),
  );
  const pending = useMutationState({
    filters: { mutationKey: [...queryKeys.schedules.all(serverId), 'run'], status: 'pending' },
    select: (m) => (m.state.variables as ScheduleTarget).scheduleId,
  });
  const stale =
    canRead && (schedules.isError || schedules.isPaused || !schedules.isFetchedAfterMount);
  const denied =
    canRead &&
    schedules.error instanceof ApiError &&
    [401, 403, 404].includes(schedules.error.status);
  const newButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const deleteNotice = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);

  // Permission changes can precede a refreshed response. Do not pass
  // cached command text to a row or edit form after access was lost.
  const canSeeCommands = permissions.includes('console.write');
  const rows =
    !canRead || denied
      ? []
      : (schedules.data?.data ?? [])
          .filter((row) => row.serverId === serverId)
          .map((row) =>
            row.payload && (!canSeeCommands || row.action !== 'command')
              ? { ...row, payload: null }
              : row,
          );
  useEffect(() => {
    if (!denied) return;
    setEditing(null);
    setDeleting(null);
    setShowForm(false);
  }, [denied]);
  const editRow = rows.find((row) => row.id === editing?.id);
  const deleteRow = rows.find((row) => row.id === deleting?.id);
  const editStale = stale || Boolean(editing && !unchanged(editing, editRow));
  const deleteStale = stale || Boolean(deleting && !unchanged(deleting, deleteRow));
  useEffect(() => {
    if (deleting && deleteStale) deleteNotice.current?.focus();
  }, [deleting, deleteStale]);

  function closeForm() {
    restoreFocus.current = true;
    setShowForm(false);
  }
  // The button remounts when the form closes. Wait for that commit, including
  // after an asynchronous save, before attempting to restore keyboard focus.
  useEffect(() => {
    if (showForm) nameInput.current?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      newButton.current?.focus();
    }
  }, [showForm]);
  const errors = formErrors(form);
  const valid = Object.keys(errors).length === 0;

  return (
    <PageBody className="flex flex-col gap-8">
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0 flex flex-1 basis-80 flex-col gap-1">
            <h2 className={SECTION_HEADING}>Schedules</h2>
            <p className="max-w-prose text-subhead text-label-secondary">
              Schedules use their own timezone. Run dates are in your local time. After a start or
              restart, check server status before joining.
            </p>
          </div>
          <div className="flex max-w-full items-center gap-2 flex-wrap">
            {canRead ? (
              <Button
                className={ACTION}
                variant="outline"
                isLoading={refreshing}
                onClick={() => {
                  if (refreshing) return;
                  setRefreshing(true);
                  void schedules
                    .refetch({ cancelRefetch: false })
                    .finally(() => setRefreshing(false));
                }}
              >
                Refresh
              </Button>
            ) : null}
            {!showForm && allowed.length > 0 ? (
              <Button
                className={ACTION}
                ref={newButton}
                disabled={stale}
                onClick={() => {
                  setForm({
                    ...emptyForm(),
                    action: allowed.includes('restart') ? 'restart' : (allowed[0] ?? 'restart'),
                  });
                  setShowForm(true);
                }}
                size="lg"
              >
                <Calendar aria-hidden />
                New schedule
              </Button>
            ) : null}
          </div>
        </div>

        {showForm ? (
          <form
            className="min-w-0 flex flex-col gap-6 rounded-md border border-separator-strong py-4 px-[min(1rem,3vw)] sm:p-6 wrap-anywhere"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!valid || stale || create.isPending || !allowed.includes(form.action)) return;
              create.mutate(toRequest(form), {
                onSuccess: (schedule) => {
                  closeForm();
                  setForm(emptyForm());
                  toast.create({
                    title: `${schedule.name} scheduled`,
                    description: schedule.nextRunAt
                      ? `First run ${localDate(schedule.nextRunAt)}.`
                      : 'Saved but disabled. It will not run until enabled.',
                    type: 'success',
                  });
                },
                onError: (cause: unknown) =>
                  toast.create({
                    title: 'Could not save the schedule',
                    description: failureHint(cause),
                    type: 'error',
                  }),
              });
            }}
          >
            <ScheduleFields
              allowed={allowed}
              nameInput={nameInput}
              errors={errors}
              onChange={setForm}
              showPresets
              value={form}
            />

            <div className="flex flex-wrap items-center gap-3">
              <Button
                {...(valid ? {} : { 'aria-describedby': 'schedule-create-hint' })}
                className={ACTION}
                disabled={!valid || stale || !allowed.includes(form.action)}
                isLoading={create.isPending}
                size="lg"
                type="submit"
              >
                Create schedule
              </Button>
              <Button
                className={ACTION}
                disabled={create.isPending}
                onClick={closeForm}
                type="button"
                variant="ghost"
              >
                Cancel
              </Button>
              {!valid ? (
                <p className="text-caption text-label-tertiary" id="schedule-create-hint">
                  {Object.values(errors)[0]}
                </p>
              ) : null}
            </div>
          </form>
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        {!canRead ? (
          <p role="status" className="text-subhead text-label-secondary">
            You need permission to view existing schedules.
          </p>
        ) : null}
        {canRead && schedules.isPending ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-24 rounded-md" />
            <Skeleton className="h-24 rounded-md" />
            <span className="sr-only" role="status">
              Loading schedules.
            </span>
          </div>
        ) : null}

        {canRead && (schedules.isError || schedules.isPaused) ? (
          <p role="alert" className="text-subhead text-label">
            {denied
              ? 'Schedules are unavailable. Check your access.'
              : rows.length
                ? 'Could not refresh schedules. These are the last known results. Refresh before making changes.'
                : 'Could not load schedules. Check your connection and refresh.'}
          </p>
        ) : null}
        {canRead && schedules.isSuccess && rows.length === 0 && !showForm ? (
          <EmptyState
            className="px-0 wrap-anywhere"
            description={
              supportsCommands
                ? 'Schedule a restart, a backup or a console command.'
                : 'Schedule a restart or a backup.'
            }
            icon={<Clock />}
            size="sm"
            title="Nothing is scheduled"
          >
            {allowed.includes('restart') && !stale ? (
              <Button
                className={ACTION}
                onClick={() => {
                  const preset = PRESETS[0];
                  if (!preset) return;
                  setForm({
                    ...emptyForm(),
                    name: preset.name,
                    cron: preset.cron,
                    action: preset.action,
                    payload: preset.payload ?? '',
                  });
                  setShowForm(true);
                }}
              >
                Add a nightly restart
              </Button>
            ) : null}
          </EmptyState>
        ) : null}

        {rows.length > 0 ? (
          <ul className="flex flex-col divide-y divide-separator border-y border-separator">
            {rows.map((schedule) => (
              <ScheduleRow
                key={schedule.id}
                onDelete={() => setDeleting(schedule)}
                onEdit={() => setEditing(schedule)}
                stale={stale}
                canWrite={canWrite}
                canRun={allowed.includes(schedule.action)}
                unsupportedCommand={!supportsCommands && schedule.action === 'command'}
                canPauseCommand={canSeeCommands}
                canEdit={allowed.length > 0}
                runPending={pending.includes(schedule.id)}
                schedule={schedule}
              />
            ))}
          </ul>
        ) : null}
      </section>

      <EditDialog
        allowed={allowed}
        active={
          editRow?.lastRunStatus === 'running' || Boolean(editRow && pending.includes(editRow.id))
        }
        stale={editStale}
        isPending={update.isPending}
        onClose={() => setEditing(null)}
        onSave={(next) => {
          if (!editing || editStale || update.isPending || !allowed.includes(next.action)) return;
          update.mutate(
            { ...target(editing), patch: toRequest(next) },
            {
              onSuccess: () => {
                setEditing(null);
                toast.create({ title: `${next.name.trim()} updated`, type: 'success' });
              },
              onError: (cause: unknown) =>
                toast.create({
                  title: 'Could not save the change',
                  description: failureHint(cause),
                  type: 'error',
                }),
            },
          );
        }}
        schedule={denied ? null : editing}
      />

      <AlertDialog
        initialFocusEl={() => keep.current}
        onOpenChange={({ open }) => (open ? undefined : setDeleting(null))}
        open={!denied && deleting !== null}
      >
        <AlertDialogContent size="sm">
          <AlertDialogBody
            tabIndex={0}
            role="region"
            aria-label="Deletion details"
            className="flex flex-col gap-3 text-subhead text-label-secondary wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
          >
            <AlertDialogTitle className="font-sans text-title-3 font-semibold text-label">
              Delete schedule?
            </AlertDialogTitle>
            <AlertDialogDescription
              ref={deleteNotice}
              tabIndex={-1}
              className="text-subhead text-label-secondary"
            >
              {deleteStale
                ? 'This schedule may have changed. Close this dialog and refresh.'
                : 'This removes future runs and keeps existing backups. A run already in progress will continue.'}
            </AlertDialogDescription>
            <div>
              <p className="font-medium text-label">{deleting?.name}</p>
              {deleting ? (
                <p>
                  {describeCron(deleting.cron) ?? deleting.cron} {deleting.timezone}
                </p>
              ) : null}
            </div>
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel ref={keep} className={ACTION}>
              Keep it
            </AlertDialogCancel>
            <AlertDialogAction
              className={ACTION}
              disabled={deleteStale}
              isLoading={remove.isPending}
              onClick={() => {
                if (!deleting || deleteStale || remove.isPending) return;
                remove.mutate(target(deleting), {
                  onSuccess: () => {
                    setDeleting(null);
                    toast.create({ title: `Deleted ${deleting.name}`, type: 'success' });
                  },
                  onError: (cause: unknown) =>
                    toast.create({
                      title: 'Could not delete the schedule',
                      description: failureHint(cause),
                      type: 'error',
                    }),
                });
              }}
              variant="destructive"
            >
              Delete schedule
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageBody>
  );
});

// =======================================================================================

function ScheduleFields({
  allowed,
  nameInput,
  value,
  onChange,
  errors,
  showPresets = false,
}: {
  allowed: ScheduleAction[];
  nameInput?: React.RefObject<HTMLInputElement | null>;
  value: FormState;
  onChange: (next: FormState) => void;
  errors: Record<string, string>;
  showPresets?: boolean;
}) {
  const cron = useRef<HTMLInputElement>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const { advanced: advancedMode } = useAdvancedMode();
  const zones = useMemo(
    () => [...new Set([...timeZoneOptions(), value.timezone])],
    [value.timezone],
  );
  // Global mode opens it; a cron error opens it whatever the mode, because an invalid
  // expression the user cannot see is a form they cannot submit and cannot debug.
  const advancedOpen = showAdvanced || advancedMode || Boolean(errors.cron);

  const activePreset = PRESETS.find(
    (preset) => preset.cron === value.cron.trim() && preset.action === value.action,
  );

  return (
    <FieldGroup className="gap-6">
      {showPresets && PRESETS.some((p) => allowed.includes(p.action)) ? (
        <fieldset className="min-w-0 flex flex-col gap-3">
          <legend className="mb-2 text-subhead font-medium text-label">Start from a preset</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {PRESETS.filter((p) => allowed.includes(p.action)).map((preset) => {
              const selected = activePreset?.id === preset.id;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    'flex min-h-11 flex-col gap-1 rounded-md border p-3 text-start',
                    'transition-[background-color,border-color] duration-[var(--pl-duration-fast)]',
                    'motion-reduce:transition-none',
                    selected
                      ? 'border-accent bg-accent-subtle'
                      : 'border-separator-strong hover:bg-surface-hover',
                  )}
                  key={preset.id}
                  onClick={() =>
                    onChange({
                      ...value,
                      name: value.name.trim() === '' ? preset.name : value.name,
                      cron: preset.cron,
                      action: preset.action,
                      payload: preset.payload ?? '',
                    })
                  }
                  type="button"
                >
                  <span className="text-subhead font-medium text-label">{preset.name}</span>
                  <span className="text-caption text-label-secondary">{preset.blurb}</span>
                  <span className="text-caption text-label-tertiary">
                    {describeCron(preset.cron)}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      ) : null}

      <Field invalid={Boolean(errors.name)} required>
        <FieldLabel>Name</FieldLabel>
        <Input
          className={cn(FIELD, 'max-w-sm')}
          maxLength={64}
          name="scheduleName"
          ref={nameInput}
          onChange={(event) => onChange({ ...value, name: event.target.value })}
          placeholder="Nightly restart"
          value={value.name}
        />
        <FieldError>{errors.name}</FieldError>
      </Field>

      <Field>
        <FieldLabel>Action</FieldLabel>
        <NativeSelect
          className="w-full max-w-sm [&>select]:h-11"
          onChange={(event) => onChange({ ...value, action: event.target.value as ScheduleAction })}
          size="lg"
          value={value.action}
        >
          {(Object.keys(ACTION_LABELS) as ScheduleAction[]).map((action) => (
            <NativeSelectOption disabled={!allowed.includes(action)} key={action} value={action}>
              {ACTION_LABELS[action]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>

      {value.action === 'command' && allowed.includes('command') ? (
        <Field invalid={Boolean(errors.payload)} required>
          <FieldLabel>Command</FieldLabel>
          <Input
            className={cn(FIELD, 'max-w-sm font-mono')}
            maxLength={500}
            name="schedulePayload"
            onChange={(event) => onChange({ ...value, payload: event.target.value })}
            placeholder="save-all"
            value={value.payload}
          />
          <FieldHelper>
            Sent to the server’s console exactly as written, with no prefix.
          </FieldHelper>
          <FieldError>{errors.payload}</FieldError>
        </Field>
      ) : null}

      <CronPreview cron={value.cron} timezone={value.timezone} invalid={Boolean(errors.cron)} />

      {/*
        The raw expression is the advanced path, not the front door — but it is never hidden
        when it is the thing that is wrong.
      */}
      {!advancedOpen ? (
        <Button
          aria-expanded={false}
          className={cn(ACTION, 'w-fit text-label-secondary')}
          onClick={() => {
            setShowAdvanced(true);
            requestAnimationFrame(() => cron.current?.focus());
          }}
          type="button"
          variant="ghost"
        >
          <ChevronDown aria-hidden />
          Edit the timing
        </Button>
      ) : (
        <div className="flex min-w-0 flex-col gap-6 border-t border-separator-strong pt-4 wrap-anywhere">
          <Field invalid={Boolean(errors.cron)} required>
            <FieldLabel>Cron expression</FieldLabel>
            <Input
              className={cn(FIELD, 'max-w-xs px-1.5 sm:px-3 font-mono')}
              name="scheduleCron"
              ref={cron}
              onChange={(event) => onChange({ ...value, cron: event.target.value })}
              placeholder="0 4 * * *"
              spellCheck={false}
              value={value.cron}
            />
            <FieldHelper>
              Enter the minute, hour, day of month, month and weekday. <code>0 4 * * *</code> means
              04:00 every day.
            </FieldHelper>
            <FieldError>{errors.cron}</FieldError>
          </Field>

          <Field>
            <FieldLabel>Timezone</FieldLabel>
            <NativeSelect
              className="w-full max-w-sm [&>select]:h-11"
              onChange={(event) => onChange({ ...value, timezone: event.target.value })}
              size="lg"
              value={value.timezone}
            >
              {zones.map((zone) => (
                <NativeSelectOption key={zone} value={zone}>
                  {zone}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldHelper>Platter uses this timezone when clocks change.</FieldHelper>
          </Field>
        </div>
      )}
      <div className="flex max-w-xl flex-col gap-4">
        {value.action !== 'start' ? (
          <Field orientation="horizontal" className="min-h-11 flex-wrap gap-x-4">
            <div className="flex min-w-0 flex-1 basis-32 flex-col gap-1">
              <FieldLabel>Skip when the server is offline</FieldLabel>
              <FieldHelper>
                {value.action === 'backup'
                  ? value.onlyWhenOnline
                    ? 'Turn this off to back up a stopped server.'
                    : 'Backups can run while the server is stopped.'
                  : value.onlyWhenOnline
                    ? 'Platter skips this task when the server is off.'
                    : 'Platter will try this task even when the server is off.'}
              </FieldHelper>
            </div>
            <Switch
              checked={value.onlyWhenOnline}
              className="hit-target"
              onCheckedChange={({ checked }) =>
                onChange({ ...value, onlyWhenOnline: checked === true })
              }
            />
          </Field>
        ) : null}
        <Field orientation="horizontal" className="min-h-11 flex-wrap gap-x-4">
          <div className="flex min-w-0 flex-1 basis-32 flex-col gap-1">
            <FieldLabel>Enabled</FieldLabel>
            <FieldHelper>
              {value.enabled
                ? 'Turn this off to pause future runs.'
                : 'Paused. Manual runs are still allowed.'}
            </FieldHelper>
          </div>
          <Switch
            checked={value.enabled}
            className="hit-target"
            onCheckedChange={({ checked }) => onChange({ ...value, enabled: checked === true })}
          />
        </Field>
      </div>
    </FieldGroup>
  );
}

/** What the expression means, and when it actually fires. Always visible. */
function CronPreview({
  cron,
  timezone,
  invalid,
}: {
  cron: string;
  timezone: string;
  invalid: boolean;
}) {
  const description = invalid ? null : describeCron(cron);
  const runs = useMemo(() => nextCronRuns(cron, timezone, 3), [cron, timezone]);

  return (
    <div
      aria-live="polite"
      className="flex min-w-0 flex-col gap-2 rounded-md bg-bg-sunken py-4 px-[min(1rem,3vw)] wrap-anywhere"
      role="status"
    >
      <p className="text-subhead font-medium text-label">
        {description ?? 'This expression cannot be previewed'}
      </p>
      {description === null ? (
        <p className="text-caption text-label-secondary">
          {invalid ? (
            'Check the cron expression below.'
          ) : (
            <>
              Keep <code>{cron}</code> in {timezone} to preserve the saved timing. The server checks
              it when you save.
            </>
          )}
        </p>
      ) : runs.length > 0 ? (
        <>
          <p className="text-caption text-label-tertiary">Typical runs in {timezone}</p>
          <ul className="tabular flex flex-col gap-0.5 font-mono text-caption text-label-secondary">
            {runs.map((run) => (
              <li key={run.toISOString()}>{formatWallClock(run)}</li>
            ))}
          </ul>
          <p className="text-caption text-label-secondary">
            Clock changes can shift or skip a run. Check the exact next date after saving.
          </p>
        </>
      ) : (
        <p className="text-caption text-label-secondary">
          Nothing matches in the next four years. Check the day and month fields agree with each
          other.
        </p>
      )}
    </div>
  );
}

// =======================================================================================

function ScheduleRow({
  schedule,
  runPending,
  stale,
  canWrite,
  canRun,
  unsupportedCommand,
  canPauseCommand,
  canEdit,
  onEdit,
  onDelete,
}: {
  schedule: Schedule;
  runPending: boolean;
  stale: boolean;
  canWrite: boolean;
  canRun: boolean;
  unsupportedCommand: boolean;
  canPauseCommand: boolean;
  canEdit: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const description = describeCron(schedule.cron);
  const run = useRunScheduleNow(schedule.serverId);
  const toggle = useToggleSchedule(schedule.serverId);
  const sent = useRef(false);
  const running = schedule.lastRunStatus === 'running';
  const starting = !running && (runPending || run.isPending);
  const busy = starting || running;
  const uncertain = isUnknownRun(schedule);
  const result = uncertain
    ? LAST_RUN.unknown
    : schedule.lastRunStatus
      ? LAST_RUN[schedule.lastRunStatus]
      : null;
  const hint = runHint(schedule);
  const blocked = stale || toggle.isPending;
  const [repeat, setRepeat] = useState<Schedule | null>(null);
  const actions = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const changed =
    blocked ||
    busy ||
    !uncertain ||
    !repeat ||
    !unchanged(repeat, schedule) ||
    repeat.lastRunAt !== schedule.lastRunAt;
  useEffect(() => {
    if (repeat && changed) notice.current?.focus();
  }, [repeat, changed]);

  function start(confirmation: Schedule | null = null) {
    if (!canRun || blocked || busy || sent.current) return;
    if (!confirmation && uncertain) {
      setRepeat(schedule);
      return;
    }
    if (confirmation && changed) return;
    sent.current = true;
    setRepeat(null);
    run.mutate(
      confirmation
        ? { ...target(confirmation), confirmUnknownAt: confirmation.lastRunAt }
        : target(schedule),
      {
        onError: (cause) =>
          toast.create({
            title: 'Could not confirm the run',
            description: failureHint(cause),
            type: 'error',
          }),
        onSettled: () => {
          sent.current = false;
        },
      },
    );
  }

  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-3 py-4">
      <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1.5 wrap-anywhere">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="min-w-0 text-subhead font-medium text-label">{schedule.name}</h3>
          <span className="text-caption text-label-secondary">
            {ACTION_LABELS[schedule.action]}
          </span>
          {!schedule.enabled ? (
            <span className="text-caption text-label-secondary">
              {busy ? 'Future runs paused' : 'Paused'}
            </span>
          ) : null}
        </div>
        <p className="text-caption text-label-secondary">
          {description ?? <code className="font-mono">{schedule.cron}</code>} {schedule.timezone}
          {schedule.action === 'command' && schedule.payload ? (
            <>
              {' '}
              Runs <code className="font-mono text-label">{schedule.payload}</code>.
            </>
          ) : null}
        </p>
        {description ? (
          <AdvancedOnly>
            <code className="text-caption text-label-secondary">{schedule.cron}</code>
          </AdvancedOnly>
        ) : null}
        {unsupportedCommand ? (
          <p className="text-caption text-label">
            This server image cannot run scheduled commands.
            {schedule.enabled && canWrite && canPauseCommand
              ? ' Pause this schedule to stop further attempts.'
              : null}
          </p>
        ) : schedule.enabled && schedule.nextRunAt ? (
          <p className="text-caption text-label-secondary tabular">
            Next run <time dateTime={schedule.nextRunAt}>{localDate(schedule.nextRunAt)}</time>
          </p>
        ) : null}
        <div
          role="status"
          aria-atomic="true"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-label-secondary"
        >
          {result || starting ? (
            <>
              <span className="sr-only">{schedule.name}. </span>
              {stale ? <span>Last known</span> : null}
              <StatusCapsule
                tone={stale || starting ? 'neutral' : (result?.tone ?? 'neutral')}
                className="h-auto min-h-6 max-w-full whitespace-normal wrap-anywhere"
                pulse={!stale && busy}
              >
                {starting ? 'Starting…' : runLabel(schedule)}
              </StatusCapsule>
              {!starting && schedule.lastRunAt ? (
                <span>
                  {running || uncertain ? 'Started ' : null}
                  <time dateTime={schedule.lastRunAt}>{localDate(schedule.lastRunAt)}</time>
                </span>
              ) : null}
              {!starting && hint ? <span className="basis-full">{hint}</span> : null}
              {busy && schedule.enabled && canRun && !stale ? (
                <span className="basis-full">Pausing only stops future runs.</span>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      {canWrite ? (
        <div className="flex flex-wrap max-w-full items-center gap-3">
          {canRun || (unsupportedCommand && canPauseCommand && schedule.enabled) ? (
            <div className="flex items-center gap-2">
              <Switch
                aria-label={`${schedule.enabled ? 'Pause' : 'Resume'} ${schedule.name}`}
                checked={schedule.enabled}
                className="hit-target"
                readOnly={blocked}
                aria-disabled={blocked}
                onCheckedChange={({ checked }) => {
                  if (blocked || (unsupportedCommand && checked)) return;
                  toggle.mutate(
                    { ...target(schedule), enabled: checked === true },
                    {
                      onError: (cause) =>
                        toast.create({
                          title: 'Could not update the schedule',
                          description: failureHint(cause),
                          type: 'error',
                        }),
                    },
                  );
                }}
              />
              <span aria-hidden className="text-caption text-label-secondary">
                {schedule.enabled ? 'On' : 'Off'}
              </span>
            </div>
          ) : null}
          <Menu>
            <MenuTrigger asChild>
              <Button
                ref={actions}
                aria-label={`Actions for ${schedule.name}`}
                className="hit-target size-11 text-label-secondary hover:text-label"
                size="icon-lg"
                variant="ghost"
                disabled={stale}
              >
                <MoreVertical aria-hidden />
              </Button>
            </MenuTrigger>
            <MenuContent className="w-56 max-w-[calc(100vw-2rem)] [&_[role=menuitem]]:min-h-11 [&_[role=menuitem]]:whitespace-normal [&_[role=menuitem]]:wrap-anywhere">
              {canRun ? (
                <MenuItem disabled={blocked || busy} onClick={() => start()} value="run">
                  <Play aria-hidden />
                  {running ? 'Running' : starting ? 'Starting…' : 'Run it now'}
                </MenuItem>
              ) : null}
              {canEdit ? (
                <MenuItem
                  disabled={blocked}
                  onClick={() => {
                    if (!blocked) onEdit();
                  }}
                  value="edit"
                >
                  Edit
                </MenuItem>
              ) : null}
              {canRun || canEdit ? <MenuSeparator /> : null}
              <MenuItem
                disabled={blocked}
                onClick={() => {
                  if (!blocked) onDelete();
                }}
                value="delete"
                variant="destructive"
              >
                Delete schedule
              </MenuItem>
            </MenuContent>
          </Menu>
          {canRun && (uncertain || repeat) ? (
            <AlertDialog
              open={!!repeat}
              onOpenChange={({ open }) => {
                if (!open) setRepeat(null);
              }}
              initialFocusEl={() => cancel.current}
              finalFocusEl={() => actions.current}
            >
              <AlertDialogContent size="sm" className="[--space:min(1.5rem,24px)]">
                <AlertDialogBody
                  tabIndex={0}
                  role="region"
                  aria-label="Repeat details"
                  className="flex flex-col gap-3 text-subhead text-label-secondary wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring/72 focus-visible:ring-inset"
                >
                  <AlertDialogTitle className="font-sans text-title-3 font-semibold text-label">
                    {repeat && REPEAT[repeat.action].title}
                  </AlertDialogTitle>
                  <AlertDialogDescription
                    ref={notice}
                    tabIndex={-1}
                    className="text-subhead text-label-secondary"
                  >
                    {changed ? (
                      'The schedule or its result changed. Close and refresh.'
                    ) : (
                      <>Outcome unknown. {REPEAT[repeat.action].hint}</>
                    )}
                  </AlertDialogDescription>
                  {repeat ? (
                    <p className="text-label">
                      <bdi>{repeat.name}</bdi>
                      {repeat.lastRunAt ? (
                        <>
                          {' '}
                          · <time dateTime={repeat.lastRunAt}>{localDate(repeat.lastRunAt)}</time>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  {!changed ? <p>This runs once and keeps the schedule unchanged.</p> : null}
                </AlertDialogBody>
                <AlertDialogFooter>
                  <AlertDialogCancel ref={cancel} className={ACTION}>
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction
                    variant="destructive"
                    className={ACTION}
                    disabled={changed}
                    onClick={() => {
                      if (repeat) start(repeat);
                    }}
                  >
                    {repeat && REPEAT[repeat.action].action}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function EditDialog({
  allowed,
  stale,
  active,
  schedule,
  isPending,
  onClose,
  onSave,
}: {
  allowed: ScheduleAction[];
  stale: boolean;
  active: boolean;
  schedule: Schedule | null;
  isPending: boolean;
  onClose: () => void;
  onSave: (form: FormState) => void;
}) {
  const [form, setForm] = useState<FormState>(emptyForm);
  useEffect(() => {
    if (schedule) setForm(formFrom(schedule));
  }, [schedule]);

  const editNotice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (schedule && stale) editNotice.current?.focus();
  }, [schedule, stale]);

  const errors = formErrors(form, schedule?.cron);
  const valid = !stale && allowed.includes(form.action) && Object.keys(errors).length === 0;

  return (
    <Dialog onOpenChange={({ open }) => (open ? undefined : onClose())} open={schedule !== null}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="font-sans text-title-3 font-semibold wrap-anywhere">
            Edit schedule<span className="sr-only"> {schedule?.name}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <form
            id="edit-schedule-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) onSave(form);
            }}
          >
            <p
              ref={editNotice}
              role="status"
              tabIndex={-1}
              className="mb-3 text-subhead text-label-secondary empty:hidden"
            >
              {stale
                ? 'This schedule may have changed. Close this dialog and refresh.'
                : active
                  ? 'The current run will continue. Changes apply to future runs.'
                  : !allowed.includes(form.action)
                    ? 'Choose an action you can run.'
                    : null}
            </p>
            <ScheduleFields allowed={allowed} errors={errors} onChange={setForm} value={form} />
          </form>
        </DialogBody>
        <DialogFooter>
          <Button className={ACTION} onClick={onClose} variant="outline">
            Cancel
          </Button>
          <Button
            className={ACTION}
            disabled={!valid}
            form="edit-schedule-form"
            isLoading={isPending}
            type="submit"
          >
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
