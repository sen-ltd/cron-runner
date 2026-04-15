import { describe, it, expect } from 'vitest';
import { parseCron, nextFire, matches, CronParseError } from '../src/cron.js';

describe('parseCron', () => {
  it('parses wildcard fields', () => {
    const c = parseCron('* * * * *');
    expect(c.minute.isWildcard).toBe(true);
    expect(c.minute.values.size).toBe(60);
    expect(c.hour.values.size).toBe(24);
    expect(c.month.values.size).toBe(12);
  });

  it('parses step expressions', () => {
    const c = parseCron('*/15 * * * *');
    expect([...c.minute.values].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
  });

  it('parses range', () => {
    const c = parseCron('0 9-17 * * *');
    expect([...c.hour.values].sort((a, b) => a - b)).toEqual([
      9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
  });

  it('parses lists', () => {
    const c = parseCron('0,15,30,45 * * * *');
    expect([...c.minute.values].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
  });

  it('accepts month and day-of-week names', () => {
    const c = parseCron('0 9 * JAN-MAR MON-FRI');
    expect(c.month.values.has(1)).toBe(true);
    expect(c.month.values.has(3)).toBe(true);
    expect(c.month.values.has(4)).toBe(false);
    expect(c.dayOfWeek.values.has(1)).toBe(true);
    expect(c.dayOfWeek.values.has(5)).toBe(true);
    expect(c.dayOfWeek.values.has(0)).toBe(false);
  });

  it('collapses dayOfWeek 7 to 0', () => {
    const c = parseCron('0 0 * * 7');
    expect(c.dayOfWeek.values.has(0)).toBe(true);
  });

  it('range + step', () => {
    const c = parseCron('0 0-12/3 * * *');
    expect([...c.hour.values].sort((a, b) => a - b)).toEqual([0, 3, 6, 9, 12]);
  });

  it('rejects wrong field count', () => {
    expect(() => parseCron('* * * *')).toThrow(CronParseError);
    expect(() => parseCron('* * * * * *')).toThrow(CronParseError);
  });

  it('rejects out-of-range values', () => {
    expect(() => parseCron('60 * * * *')).toThrow(/out of range/);
    expect(() => parseCron('* 24 * * *')).toThrow(/out of range/);
  });

  it('rejects reversed range', () => {
    expect(() => parseCron('0 17-9 * * *')).toThrow(/reversed/);
  });

  it('rejects empty expression', () => {
    expect(() => parseCron('')).toThrow(/empty/);
  });

  it('rejects zero step', () => {
    expect(() => parseCron('*/0 * * * *')).toThrow(/step/);
  });
});

describe('matches + nextFire', () => {
  it('matches every minute cron', () => {
    const c = parseCron('* * * * *');
    expect(matches(c, new Date('2026-01-15T12:34:00'))).toBe(true);
  });

  it('computes next fire for 0 9 * * 1-5 (weekday 9am)', () => {
    const c = parseCron('0 9 * * 1-5');
    // Monday Jan 5 2026 at 08:00 → next fire 09:00 same day
    const from = new Date(2026, 0, 5, 8, 0, 0);
    const next = nextFire(c, from);
    expect(next).not.toBeNull();
    expect(next!.getHours()).toBe(9);
    expect(next!.getMinutes()).toBe(0);
    expect(next!.getDay()).toBe(1);
  });

  it('skips weekend for weekday cron', () => {
    const c = parseCron('0 9 * * 1-5');
    // Saturday Jan 3 2026 at 12:00 → next fire Monday 9am
    const from = new Date(2026, 0, 3, 12, 0, 0);
    const next = nextFire(c, from)!;
    expect(next.getDay()).toBe(1); // Monday
    expect(next.getHours()).toBe(9);
  });

  it('honors OR semantics between dom and dow', () => {
    // Fires at midnight on the 15th OR on any Monday.
    const c = parseCron('0 0 15 * MON');
    // From Jan 1 2026 Thu → nearest: Monday Jan 5 at 00:00 or Jan 15 00:00
    // Jan 5 should come first.
    const from = new Date(2026, 0, 1, 12, 0, 0);
    const next = nextFire(c, from)!;
    expect(next.getTime()).toBeLessThan(new Date(2026, 0, 15).getTime());
  });

  it('handles */15 minute step', () => {
    const c = parseCron('*/15 * * * *');
    const from = new Date(2026, 0, 5, 12, 7, 0);
    const next = nextFire(c, from)!;
    expect(next.getMinutes()).toBe(15);
  });

  it('advances past current minute (strictly future)', () => {
    const c = parseCron('* * * * *');
    const from = new Date(2026, 0, 5, 12, 7, 0);
    const next = nextFire(c, from)!;
    expect(next.getTime()).toBeGreaterThan(from.getTime());
  });
});
