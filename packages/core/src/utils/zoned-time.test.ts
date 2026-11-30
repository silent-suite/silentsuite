import { describe, it, expect } from 'vitest';
import { isKnownTimeZone, wallTimeInZone, wallTimeToInstant, zoneOffsetMs } from './zoned-time.js';

const HOUR = 3_600_000;

// Inputs are built with Date.UTC and compared as exact numbers or ISO strings, so the
// results do not depend on the machine's own time zone.
describe('isKnownTimeZone', () => {
  it('accepts an IANA zone and rejects a made-up one', () => {
    expect(isKnownTimeZone('Europe/Berlin')).toBe(true);
    expect(isKnownTimeZone('Not/AZone')).toBe(false);
  });
});

describe('zoneOffsetMs', () => {
  it('is one hour in Berlin in winter and two in summer', () => {
    expect(zoneOffsetMs('Europe/Berlin', Date.UTC(2026, 0, 15, 12))).toBe(HOUR);
    expect(zoneOffsetMs('Europe/Berlin', Date.UTC(2026, 6, 15, 12))).toBe(2 * HOUR);
  });
});

describe('wallTimeInZone', () => {
  it('reads an instant as the zone-local wall clock, as if it were UTC', () => {
    expect(wallTimeInZone('America/New_York', Date.UTC(2026, 0, 1, 3, 0))).toBe(Date.UTC(2025, 11, 31, 22, 0));
  });
});

describe('wallTimeToInstant', () => {
  it('converts an ordinary wall time', () => {
    const instant = wallTimeToInstant('Europe/Berlin', Date.UTC(2026, 6, 15, 12, 0));
    expect(new Date(instant!).toISOString()).toBe('2026-07-15T10:00:00.000Z');
  });

  it('picks the first occurrence when the clock goes back and 02:30 happens twice', () => {
    const instant = wallTimeToInstant('Europe/Berlin', Date.UTC(2026, 9, 25, 2, 30));
    expect(new Date(instant!).toISOString()).toBe('2026-10-25T00:30:00.000Z');
  });

  it('uses the offset from before the jump when the clock skips and 02:30 does not exist', () => {
    const instant = wallTimeToInstant('Europe/Berlin', Date.UTC(2026, 2, 29, 2, 30));
    expect(new Date(instant!).toISOString()).toBe('2026-03-29T01:30:00.000Z');
  });

  it('returns null for an unknown zone', () => {
    expect(wallTimeToInstant('Not/AZone', 0)).toBeNull();
  });
});
