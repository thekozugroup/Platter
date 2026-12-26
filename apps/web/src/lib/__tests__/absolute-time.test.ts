import { expect, it } from 'vitest';
import { absoluteTime } from '@/lib/utils';

it('shows the local date, seconds and zone for an exact instant', () => {
  const instant = '2026-11-01T06:25:37Z';
  const parts = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'long',
  }).formatToParts(new Date(instant));
  const text = absoluteTime(instant);
  for (const type of ['year', 'second', 'timeZoneName']) {
    const part = parts.find((value) => value.type === type);
    expect(part).toBeDefined();
    expect(text).toContain(part!.value);
  }
  expect(absoluteTime(Date.parse(instant))).toBe(text);
  expect(absoluteTime(new Date(instant))).toBe(text);
  expect(absoluteTime('not a timestamp')).toBe('Unknown time');
});
