/**
 * The program deliverables that go into a new client's "Client Work" list.
 *
 * Why this exists (2026-11-23, Tyler): the old client folder template made six
 * service lists (SEO, Account Management, Ads Coordination, Special Requests,
 * PR & Authority, Social & Creative). A usage pull that day found 478 of 804
 * client-folder lists empty and five of the six lists almost never used. The
 * one pattern people did use was a single list per client holding that
 * client's contract deliverables (Vanessa's "Practice Pro Client Deliverables").
 * The template now has ONE list, "Client Work", with a Service dropdown, and
 * this table seeds it.
 *
 * WHAT IS (AND IS NOT) HERE
 *  - The year's discrete, dated deliverables from each agreement's Exhibit A
 *    (see packages.ts scopeNotes): press releases after the first, events,
 *    graphic design projects, award nominations, the lead magnet.
 *  - NOT the first 90 days: the onboarding checklist (clickup.onboarding_list,
 *    managed by WhizHQ's Onboarding Manager) already covers the first press
 *    release, booking the first event, ads discovery, DSW training, and so on.
 *  - NOT monthly production (blogs, GBP posts, newsletters, reports): WhizHQ
 *    produces and tracks those, and the folder's Client Panel shows their
 *    status for the month. A ClickUp task per blog would only be busywork.
 *
 * Service names must match the "Service" dropdown on the Client Work list
 * (SERVICE_OPTIONS). Dates are days after the program start date.
 */

import type { PackageKey } from './packages.js';

export const SERVICE_OPTIONS = [
  'Account', 'SEO', 'GBP & Reviews', 'Content & Blog', 'Newsletter & Email',
  'Social & Creative', 'PR & Events', 'Ads', 'Website', 'Reporting',
] as const;
export type Service = (typeof SERVICE_OPTIONS)[number];

export const SERVICE_COLORS: Record<Service, string> = {
  Account: '#87909e', SEO: '#1090e0', 'GBP & Reviews': '#0f9d9f', 'Content & Blog': '#3db88b',
  'Newsletter & Email': '#5f55ee', 'Social & Creative': '#ee5e99', 'PR & Events': '#e16b16',
  Ads: '#f8ae00', Website: '#b660e0', Reporting: '#4466ff',
};

export const CLIENT_WORK_LIST = 'Client Work';
export const CLIENT_WORK_DESCRIPTION =
  'Everything we deliver for this client: one task per deliverable or request, with Service set. ' +
  'Program deliverables are added at onboarding; add requests here as they come in. ' +
  'Website edits still go to Website Requests.';

interface Item { name: string; service: Service; day: number; description: string }
export interface Deliverable { name: string; service: Service; dueMs: number; description: string }

const DAY_MS = 86_400_000;

function series(count: number, firstNumber: number, total: number, startDay: number, everyDays: number,
  name: (n: number, total: number) => string, service: Service, description: string): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < count; i++) {
    out.push({ name: name(firstNumber + i, total), service, day: startDay + i * everyDays, description });
  }
  return out;
}

const PR_NOTE = 'Write, get client approval, distribute. Build it in WhizHQ (Press Release).';
const EVENT_NOTE = 'Event or webinar held, with invites, reminders and follow-up sent. Client needs 6-8 weeks notice, so lock the date early.';
const DESIGN_NOTE = 'One graphic design project from the agreement (for example a brochure, poster or review card).';

const SCHEDULE: Record<PackageKey, Item[]> = {
  smart_start: [
    { name: 'Annual press release distributed', service: 'PR & Events', day: 120, description: `1 press release per year. ${PR_NOTE}` },
  ],
  practice_pro: [
    { name: 'Lead magnet live', service: 'Content & Blog', day: 60, description: 'Lead magnet built, on the site and connected to ClinicWhiz.' },
    { name: 'Graphic design project 1 of 2', service: 'Social & Creative', day: 60, description: DESIGN_NOTE },
    { name: 'Healthcare Impact Award nomination', service: 'PR & Events', day: 90, description: 'Healthcare Impact Award plus other award nomination submissions.' },
    // The first of the four is in the onboarding checklist.
    ...series(3, 2, 4, 120, 90, (n, t) => `Press release ${n} of ${t}`, 'PR & Events', `1 press release per quarter. ${PR_NOTE}`),
    { name: 'Signature screening event or webinar held', service: 'PR & Events', day: 150, description: `1 per year. ${EVENT_NOTE}` },
    { name: 'Graphic design project 2 of 2', service: 'Social & Creative', day: 240, description: DESIGN_NOTE },
  ],
  whiz_works: [
    { name: 'Lead magnet live', service: 'Content & Blog', day: 60, description: 'Lead magnet built, on the site and connected to ClinicWhiz.' },
    // The first of the twelve is in the onboarding checklist.
    ...series(11, 2, 12, 60, 30, (n, t) => `Press release ${n} of ${t}`, 'PR & Events', `1 press release per month. ${PR_NOTE}`),
    ...series(4, 1, 4, 60, 90, (n, t) => `Graphic design project ${n} of ${t}`, 'Social & Creative', DESIGN_NOTE),
    ...series(4, 1, 4, 90, 90, (n, t) => `Event or webinar ${n} of ${t} held`, 'PR & Events', `1 per quarter. ${EVENT_NOTE}`),
    { name: 'Top Doctor Magazine interview and feature', service: 'PR & Events', day: 90, description: 'Interview done and feature published.' },
    { name: 'Award nominations submitted', service: 'PR & Events', day: 120, description: 'Award nomination submissions for the year.' },
  ],
  whiz_launch: [
    { name: 'Directory listings pushed (20+)', service: 'SEO', day: 30, description: 'One-time push of 20+ directory listings.' },
    { name: 'Day 60 results review and retainer conversation', service: 'Account', day: 60, description: 'Review results with the client and discuss converting to a retainer (converting waives the retainer onboarding fee).' },
    { name: 'Program event or webinar held', service: 'PR & Events', day: 75, description: `The program's one fully managed event. ${EVENT_NOTE}` },
    { name: 'Wrap-up report and final results meeting', service: 'Reporting', day: 88, description: 'Performance report, before/after snapshot, final results meeting.' },
  ],
};

/** The dated deliverables for a program, in due order. Empty for an unknown program. */
export function deliverablesFor(pkg: PackageKey | null, startMs: number): Deliverable[] {
  if (!pkg) return [];
  return (SCHEDULE[pkg] ?? [])
    .map((i) => ({ name: i.name, service: i.service, description: i.description, dueMs: startMs + i.day * DAY_MS }))
    .sort((a, b) => a.dueMs - b.dueMs || a.name.localeCompare(b.name));
}
