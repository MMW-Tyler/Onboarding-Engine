/**
 * MMW program (agreement type) definitions.
 *
 * The Sales Intake form's "MMW Package" answer is free text typed/selected by a
 * rep ("Practice Pro Program", "The Whiz Works", "smart start"), so everything
 * downstream matches on a normalized key rather than the raw string.
 *
 * `deliverables` is the per-program scope of services, expressed as the ClickUp
 * *Master Account Tracker* custom-field names and the exact dropdown option
 * labels those fields offer. clickup.master_tracker resolves the names against
 * the live field definitions, so renaming an option in ClickUp shows up as a
 * warn in the run log instead of writing a stale UUID.
 *
 * Source of truth: the 2027 program agreements (PandaDoc / Drive, Exhibit A
 * "Scope of Services"), which replaced the 2026 ones in December 2026 for every
 * new client and upgrade. Clients who signed a 2026 agreement keep those terms,
 * so clickup.master_tracker says in Notes which year it filled in. Keep this
 * table (and AGREEMENT_YEAR) in sync when a program's scope changes; it is
 * deliberately data, not logic.
 *
 * Picking an option: WhizHQ's Whizbot compares these dropdowns with the signed
 * agreement. A count it can read ("1 Quarterly") has to be exactly right; when
 * the dropdown has no option for the real count, use "Custom (See Notes)",
 * which Whizbot never compares, and put the count in scopeNotes.
 */

/** The agreement version PACKAGES and deliverables.ts describe. */
export const AGREEMENT_YEAR = 2027;

export type PackageKey = 'smart_start' | 'practice_pro' | 'whiz_works' | 'whiz_launch';

export interface PackageDefinition {
  key: PackageKey;
  /** Human label, and the "Contract Type" dropdown option in the tracker. */
  contractType: string;
  /**
   * How the program is billed:
   *  - 'monthly': an ongoing retainer. `price` is the monthly investment and the
   *    tracker's Monthly Committment field gets it (or the intake's invoice
   *    amount, which wins).
   *  - 'fixed': a one-time program fee covering the whole term. `price` is that
   *    TOTAL, and Monthly Committment is deliberately left blank - writing a
   *    program total into a monthly field overstates MRR by the term length.
   *    The total goes in the tracker's Notes instead.
   */
  billing: 'monthly' | 'fixed';
  /** Monthly investment ('monthly') or the whole program fee ('fixed'), in dollars. */
  price: number;
  /**
   * Contract length in months. On a 'monthly' program this is only the fallback
   * for an intake that gives no parseable length; on a 'fixed' program the term
   * is set by the agreement, so this wins over whatever the intake says.
   */
  termMonths: number;
  /** Tracker custom field name -> dropdown option label. */
  deliverables: Record<string, string>;
  /** Scope notes that no tracker field can express (cadences, counts). */
  scopeNotes: string[];
  /**
   * Invoice amounts other than `price` that the agreement itself sets, so the
   * tracker does not flag them as a mismatch. `total` is the program total that
   * amount belongs to, and `note` is added to Notes.
   */
  otherInvoices?: { amount: number; total: number; note: string }[];
}

const WEBSITE_ADD_ON = 'Invoice matches the $3,997 website add-on ($8,997 total): website work and hosting are included, so set MMW Hosting and MMW Built Website to match.';

/**
 * Deliverables shared by all four programs (Exhibit A of each agreement):
 * SEO/AEO, blogs, GBP optimization + posts, directory listings, WordPress
 * hosting, and the ClinicWhiz (GHL) CRM with review automation.
 *
 * Whiz Launch spreads this too but overrides the pieces a 3-month launch sprint
 * does differently (fixed blog/listing counts) or does not include at all
 * (hosting - those clients keep their own website). Ads are not here because
 * Whiz Launch only has them when the client picks them.
 */
const COMMON: Record<string, string> = {
  'SEO Services': 'Yes',
  Blogs: 'Yes',
  'GBP Optimization': 'Yes',
  'GBP Posting': 'Yes',
  Citations: 'Yes',
  'MMW Hosting': 'Yes',
  'GHL Subaccount': 'Yes',
  'Reputation Management': 'Yes',
  // Organic social is the client's own job on every program - MMW never posts
  // for them, it only supplies the Dr. Social Whiz platform where included.
  'DFY Social Media': 'No',
  'Video Services': 'No',
};

export const PACKAGES: Record<PackageKey, PackageDefinition> = {
  smart_start: {
    key: 'smart_start',
    contractType: 'Smart Start',
    billing: 'monthly',
    price: 2597,
    termMonths: 12,
    deliverables: {
      ...COMMON,
      'Lead Gen Ads Management': 'Yes',
      // Two a year; the dropdown has no such option.
      'Press Releases': 'Custom (See Notes)',
      // Smart Start is for practices that run their own email, social, and events.
      'E-Mail Marketing': 'No',
      'Dr. Social Whiz Access': 'No',
      'Events & Webinars': 'No',
      'Lead Magnet': 'No',
      'Top Doctor Magazine Feature': 'No',
    },
    scopeNotes: [
      'SEO/AEO + 2 blogs per month',
      '2 press releases per year (launch release timed to the website, then a milestone release)',
      'Meta ads - 1 topic',
      'ChatGPT business profile setup + quarterly AI visibility check',
      'Monthly performance report',
      '1 hr/month of professional services included, $300/hr beyond that (written approval required first)',
      'Client runs their own email marketing, social, and events (a-la-carte)',
    ],
  },
  practice_pro: {
    key: 'practice_pro',
    contractType: 'Practice Pro',
    billing: 'monthly',
    price: 3597,
    termMonths: 12,
    deliverables: {
      ...COMMON,
      'Lead Gen Ads Management': 'Yes',
      // Six a year; the dropdown has no such option.
      'Press Releases': 'Custom (See Notes)',
      'E-Mail Marketing': 'Yes',
      'E-Mail Marketing Platorm': 'GHL', // field name is misspelled in ClickUp
      'Dr. Social Whiz Access': 'Yes',
      // One signature experience a year; the dropdown has no "1 Annually"
      // option, so the cadence lives in the Notes field instead.
      'Events & Webinars': 'Yes',
      'Lead Magnet': 'Yes',
      'Top Doctor Magazine Feature': 'No',
    },
    scopeNotes: [
      'SEO/AEO + 2 blogs per month',
      '6 press releases per year, including the website launch release',
      'Ads - up to 2 platforms (Meta, Google, ChatGPT), 2 topics total',
      '1 signature experience per year: event, webinar, licensed screening or Top Docs Podcast interview (client picks)',
      'ChatGPT business profile setup + quarterly AI visibility check',
      'Patient referral program',
      'Graphic design - 2 projects per year',
      'Healthcare Impact Award + other award nominations once Google reviews reach 50+ at a 4.8+ average (award fees not included)',
      'Monthly performance report',
      '2 hrs/month of professional services included, $300/hr beyond that (written approval required first)',
    ],
  },
  /**
   * The 3-month new-practice launch sprint (Whiz Launch Program Agreement).
   * Everything here is delivered ONCE inside the Program Term rather than on a
   * monthly rotation, which is why several fields read "Custom (See Notes)"
   * where a retainer would read "Yes": the tracker's dropdowns describe an
   * ongoing cadence and this program has none.
   *
   * The structural differences from Practice Pro: the client keeps their own
   * website (no website work and no MMW hosting unless they buy the $3,997
   * add-on), there are no professional service hours, and the whole engagement
   * is a fixed $5,000 rather than a retainer.
   *
   * 'Lead Gen Ads Management' is left out on purpose: the client picks a
   * newsletter OR Meta ads, and that dropdown only offers Yes and No. It stays
   * blank until someone records the choice.
   */
  whiz_launch: {
    key: 'whiz_launch',
    contractType: 'Whiz Launch',
    billing: 'fixed',
    price: 5000,
    termMonths: 3,
    deliverables: {
      ...COMMON,
      // Fixed counts for the whole program, not a monthly cadence - the exact
      // numbers live in scopeNotes and land in the tracker's Notes field.
      Blogs: 'Custom (See Notes)',
      Citations: 'Custom (See Notes)',
      // No website build and no hosting: Whiz Launch is sold to practices that
      // already have a site. This is the one deliverable the retainers all have
      // and this program does not.
      'MMW Hosting': 'No',
      'Press Releases': '1 Lifetime',
      // Email is NOT conditional on the client's choose-one: the managed event
      // runs its invites, RSVP confirmations, reminders and follow-up sequence
      // through GHL regardless. The choose-one only decides whether they also
      // get a recurring newsletter (see scopeNotes).
      'E-Mail Marketing': 'Yes',
      'E-Mail Marketing Platorm': 'GHL',
      'Dr. Social Whiz Access': 'Yes',
      'Events & Webinars': '1 Lifetime',
      'Lead Magnet': 'No',
      'Top Doctor Magazine Feature': 'No',
    },
    scopeNotes: [
      '3-month launch sprint delivered once, NOT a monthly rotation',
      '30-page marketing analysis report + 1:1 Zoom strategy session',
      '3 blogs for the program (not per month)',
      '1 press release, distributed for media pickup',
      '20+ directory listings (one-time push, not the retainers\' 40+ ongoing)',
      'GBP optimization + posts, 5-star Google review campaigns',
      'ChatGPT business profile setup (a brand-new practice can only claim it once ChatGPT lists it)',
      'Dr. Social Whiz scheduler access',
      'Client picks ONE: monthly email newsletter OR Meta ad management on 1 topic - confirm at the strategy session, record it here and set Lead Gen Ads Management',
      '1 event or webinar, fully managed (Eventbrite, invite funnel, social, email, SMS, RSVP, post-event follow-up). Client owes 6-8 weeks notice, so book the date early',
      'No website work or hosting included - only with the $3,997 website add-on ($8,997 total)',
      'No professional service hours - out-of-scope work is $300/hr (written approval required first)',
      'Wrap-up: performance report, before/after snapshot, final results meeting',
      'Payment: in full at signing, or 3 payments of $1,666.67 (signing, Day 30, Day 60)',
      'Day 60: MMW contacts the client to review results and discuss converting to a retainer (converting waives the retainer setup fee)',
    ],
    otherInvoices: [
      { amount: 1666.67, total: 5000, note: '' }, // one of the 3 payments
      { amount: 2999, total: 8997, note: WEBSITE_ADD_ON }, // one of 3 payments with the add-on
      { amount: 8997, total: 8997, note: WEBSITE_ADD_ON },
    ],
  },
  whiz_works: {
    key: 'whiz_works',
    contractType: 'Whiz Works',
    billing: 'monthly',
    price: 5497,
    termMonths: 12,
    deliverables: {
      ...COMMON,
      'Lead Gen Ads Management': 'Yes',
      'Press Releases': '1 Monthly',
      'E-Mail Marketing': 'Yes',
      'E-Mail Marketing Platorm': 'GHL',
      'Dr. Social Whiz Access': 'Yes',
      'Events & Webinars': '1 Per Quarter',
      'Lead Magnet': 'Yes',
      'Top Doctor Magazine Feature': 'Yes',
    },
    scopeNotes: [
      'SEO/AEO + 3 blogs per month',
      '1 press release per month (12/year)',
      'Ads - any of Meta, Google and ChatGPT, up to 3 topics total',
      '4 signature experiences per year, 1 per quarter: event, webinar, licensed screening or Top Docs Podcast interview (client picks)',
      'ChatGPT business profile setup and upkeep + quarterly AI visibility check',
      'Patient referral program',
      'Graphic design - 4 projects per year',
      'Monthly executive dashboard',
      'Top Doctor Magazine interview + feature',
      'Healthcare Impact Award + other award nominations once Google reviews reach 50+ at a 4.8+ average (award fees not included)',
      '10% off the Book Publishing Service',
      '3 hrs/month of professional services included, $300/hr beyond that (written approval required first)',
    ],
  },
};

/** Ordered so a longer/more specific name is tested before a looser one. */
const PATTERNS: [RegExp, PackageKey][] = [
  // 'whiz launch' before 'whiz works' - they do not overlap, but keeping the
  // more specific brand names together and first keeps this honest if one of
  // them ever gains a longer variant.
  [/whiz\s*launch/i, 'whiz_launch'],
  [/whiz\s*works/i, 'whiz_works'],
  [/practice\s*pro/i, 'practice_pro'],
  [/smart\s*start/i, 'smart_start'],
];

/** Normalize a free-text package answer to a program key (null if none match). */
export function packageKeyOf(raw: string | null | undefined): PackageKey | null {
  if (!raw) return null;
  return PATTERNS.find(([re]) => re.test(raw))?.[1] ?? null;
}

/** The program definition for a free-text package answer, or null. */
export function packageOf(raw: string | null | undefined): PackageDefinition | null {
  const key = packageKeyOf(raw);
  return key ? PACKAGES[key] : null;
}

/**
 * Whether a package answer is one the engine runs full onboarding for. The
 * intake webhook gates on this, so adding a program to PACKAGES is all it takes
 * for its forms to start creating runs.
 */
export function isOnboardingPackage(raw: string | null | undefined): boolean {
  return packageKeyOf(raw) !== null;
}
