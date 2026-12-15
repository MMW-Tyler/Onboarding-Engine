import { describe, it, expect } from 'vitest';
import { deliverablesFor, SERVICE_OPTIONS } from './deliverables.js';

const START = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const names = (k: Parameters<typeof deliverablesFor>[0]) => deliverablesFor(k, START).map((d) => d.name);

describe('deliverablesFor - the Client Work list seed', () => {
  it('follows each agreement: press releases after the first one in onboarding', () => {
    expect(names('practice_pro').filter((n) => n.startsWith('Press release'))).toEqual([2, 3, 4, 5, 6].map((n) => `Press release ${n} of 6`));
    expect(names('whiz_works').filter((n) => n.startsWith('Press release'))).toHaveLength(11);
    expect(names('whiz_works')).toContain('Press release 12 of 12');
    expect(names('smart_start').filter((n) => n.startsWith('Press release'))).toEqual(['Press release 2 of 2']);
  });

  it('carries events and design projects at the agreed counts', () => {
    expect(names('practice_pro').filter((n) => /event/i.test(n))).toHaveLength(1);
    expect(names('whiz_works').filter((n) => /^Signature event/.test(n))).toHaveLength(4);
    expect(names('practice_pro').filter((n) => /graphic design/i.test(n))).toHaveLength(2);
    expect(names('whiz_works').filter((n) => /graphic design/i.test(n))).toHaveLength(4);
  });

  it('gives every retainer four AI visibility checks, and the referral program from Practice Pro up', () => {
    for (const k of ['smart_start', 'practice_pro', 'whiz_works'] as const) {
      expect(names(k).filter((n) => n.startsWith('AI visibility check'))).toHaveLength(4);
    }
    expect(names('smart_start')).not.toContain('Patient referral program launched');
    expect(names('practice_pro')).toContain('Patient referral program launched');
    expect(names('whiz_works')).toContain('Patient referral program launched');
    expect(names('whiz_launch').some((n) => /AI visibility|referral/i.test(n))).toBe(false);
  });

  // WhizHQ's Whizbot reads finished task names as proof of delivery
  // (mmw-platform core/whiz/desks/account/tracker.js TASK_KEYS, copied here).
  it('names tasks so Whizbot can match them to the agreement item', () => {
    const event = (n: string) => /\b(webinar|event|open house|lunch (and|&) learn|seminar|workshop)\b/i.test(n)
      && !/\b(post|flyer|social|email|graphic|reminder|follow[- ]?up|recording|eventbrite|rsvp|invite)\w*/i.test(n);
    expect(names('practice_pro').filter(event)).toHaveLength(1);
    expect(names('whiz_works').filter(event)).toHaveLength(4);
    expect(names('whiz_launch').filter(event)).toHaveLength(1);
    for (const k of ['practice_pro', 'whiz_works'] as const) {
      expect(names(k).some((n) => /impact award/i.test(n))).toBe(true);
      expect(names(k).some((n) => /lead magnet/i.test(n))).toBe(true);
    }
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
