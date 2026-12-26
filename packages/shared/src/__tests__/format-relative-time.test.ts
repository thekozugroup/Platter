import { describe, expect, it, vi } from 'vitest';
import { formatRelativeTime } from '../format.js';

const now = new Date('2026-02-01T06:00:00.000Z');
const date = (then: Date) =>
  then.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

describe('formatRelativeTime', () => {
  it('handles invalid input, epoch zero and the rounded just-now boundary', () => {
    for (const bad of [NaN, Infinity, '', 'not a date', new Date(NaN)]) {
      expect(formatRelativeTime(bad, now)).toBe('—');
    }
    expect(formatRelativeTime(0, now)).toBe(date(new Date(0)));
    expect(formatRelativeTime(0, new Date(0))).toBe('just now');
    expect(formatRelativeTime(now.getTime() - 44500, now)).toBe('just now');
    expect(formatRelativeTime(now.getTime() + 44499, now)).toBe('just now');
  });

  it('preserves local dates and signed relative values at each rollover', () => {
    const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    for (const sign of [-1, 1]) {
      for (const [seconds, unit, divisor] of [
        [45, 'second', 1],
        [59, 'second', 1],
        [60, 'minute', 60],
        [90, 'minute', 60],
        [3599, 'minute', 60],
        [3600, 'hour', 3600],
        [86399, 'hour', 3600],
        [86400, 'day', 86400],
        [604799, 'day', 86400],
      ] as const) {
        const value = new Date(now.getTime() + sign * seconds * 1000);
        expect(formatRelativeTime(value.toISOString(), now)).toBe(
          relative.format(Math.round((sign * seconds) / divisor), unit),
        );
      }
      const boundary = new Date(now.getTime() + sign * 604800000);
      expect(formatRelativeTime(boundary, now)).toBe(date(boundary));
    }
  });

  it('reuses each formatter within a burst and refreshes system defaults on the next turn', async () => {
    await Promise.resolve();
    const { DateTimeFormat, RelativeTimeFormat } = Intl;
    const calendar = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (...args) {
      return new DateTimeFormat(...args);
    });
    const relative = vi.spyOn(Intl, 'RelativeTimeFormat').mockImplementation(function (...args) {
      return new RelativeTimeFormat(...args);
    });
    try {
      formatRelativeTime(now, now);
      expect(calendar).not.toHaveBeenCalled();
      expect(relative).not.toHaveBeenCalled();
      for (let i = 0; i < 100; i++) formatRelativeTime(i, now);
      expect(calendar).toHaveBeenCalledTimes(1);
      expect(relative).not.toHaveBeenCalled();
      const earlier = now.getTime() - 60000;
      for (let i = 0; i < 100; i++) formatRelativeTime(earlier - i, now);
      expect(relative).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      formatRelativeTime(0, now);
      formatRelativeTime(earlier, now);
      expect(calendar).toHaveBeenCalledTimes(2);
      expect(relative).toHaveBeenCalledTimes(2);
    } finally {
      calendar.mockRestore();
      relative.mockRestore();
    }
  });
});
