import { describe, it, expect } from 'vitest';
import { deliverablesFor, SERVICE_OPTIONS } from './deliverables.js';

const START = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const names = (k: Parameters<typeof deliverablesFor>[0]) => deliverablesFor(k, START).map((d) => d.name);

describe('deliverablesFor - the Client Work list seed', () => {
  it('follows each agreement: press releases after the first one in onboarding', () => {
    expect(names('practice_pro').filter((n) => n.startsWith('Press release'))).toEqual(['Press release 2 of 4', 'Press release 3 of 4', 'Press release 4 of 4']);
    expect(names('whiz_works').filter((n) => n.startsWith('Press release'))).toHaveLength(11);
    expect(names('whiz_works')).toContain('Press release 12 of 12');
    expect(names('smart_start')).toEqual(['Annual press release distributed']);
  });

  it('carries events and design projects at the agreed counts', () => {
    expect(names('practice_pro').filter((n) => /event/i.test(n))).toHaveLength(1);
    expect(names('whiz_works').filter((n) => /^Event or webinar/.test(n))).toHaveLength(4);
    expect(names('practice_pro').filter((n) => /graphic design/i.test(n))).toHaveLength(2);
    expect(names('whiz_works').filter((n) => /graphic design/i.test(n))).toHaveLength(4);
  });

  it('keeps Whiz Launch inside its 90-day term', () => {
    const items = deliverablesFor('whiz_launch', START);
    expect(items.length).toBeGreaterThan(0);
    for (const d of items) expect(d.dueMs - START).toBeLessThanOrEqual(90 * DAY);
  });

  it('keeps retainers inside a 12-month term and sorts by due date', () => {
    for (const k of ['smart_start', 'practice_pro', 'whiz_works'] as const) {
      const items = deliverablesFor(k, START);
      for (const d of items) expect(d.dueMs - START).toBeLessThanOrEqual(366 * DAY);
      const due = items.map((d) => d.dueMs);
      expect(due).toEqual([...due].sort((a, b) => a - b));
    }
  });

  it('uses only Service options the dropdown has, and unique names', () => {
    for (const k of ['smart_start', 'practice_pro', 'whiz_works', 'whiz_launch'] as const) {
      const items = deliverablesFor(k, START);
      for (const d of items) expect(SERVICE_OPTIONS).toContain(d.service);
      expect(new Set(items.map((d) => d.name)).size).toBe(items.length);
    }
  });

  it('adds nothing for an unknown program', () => {
    expect(deliverablesFor(null, START)).toEqual([]);
  });
});
