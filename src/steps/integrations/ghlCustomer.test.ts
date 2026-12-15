import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../lib/http.js';

/**
 * whizhq.ghl_customer (onboarding step 0.8). What has to hold: the right people
 * are sent, a part that failed is retried and then reported without losing what
 * worked, and a WhizHQ that can't do it never fails the run.
 */
const calls: any[] = [];
let answer: () => any = () => ({});

vi.mock('../../lib/http.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/http.js')>()),
  callApi: async (_ctx: unknown, url: string, _label: string, opts: any) => {
    calls.push({ url, json: opts.json, timeoutMs: opts.timeoutMs });
    return { status: 200, ok: true, raw: '', body: answer() };
  },
}));

process.env.WHIZHQ_BASE_URL = 'https://whiz.test';
process.env.WHIZHQ_AUTOMATION_KEY = 'k';

const { getStep } = await import('../registry.js');
const { recipes } = await import('../../recipes.js');
const { ghlContactsFrom } = await import('../../lib/whizhq.js');
const { buildWave1Content } = await import('./slack.js');

const step = getStep('whizhq.ghl_customer')!;
const PROFILE = {
  office_name: 'Lakeview Clinic', doctor_email: 'doc@example.com', doctor_first_name: 'Ana', doctor_last_name: 'Lopez',
  office_manager_email: 'om@example.com', office_manager_name: 'Sam de la Cruz',
};
const ctx = (attempt = 1, profile: Record<string, unknown> = PROFILE) => ({
  run: { id: 'run-1', client_name: 'Lakeview Clinic', client_profile_json: profile },
  step: { max_attempts: 3 }, mode: 'live', attempt, logEvent: async () => {},
}) as any;
const ALL = { contact_id: 'c1', contact_url: 'https://x.test/c1', created: false, type_customer: true, tagged: true, enrolled: true, series_active: true, email_opted_out: false, others_marked: 1, problems: [] };

beforeEach(() => { calls.length = 0; answer = () => ALL; });

describe('whizhq.ghl_customer', () => {
  it('runs in full onboarding only', () => {
    const using = Object.entries(recipes).filter(([, keys]) => keys.includes('whizhq.ghl_customer')).map(([name]) => name);
    expect(using).toEqual(['full_onboarding']);
  });

  it('sends the doctor as the main contact and the office manager beside them', async () => {
    expect(await step.runReal(ctx())).toEqual({ ...ALL, returning_client: false });
    expect(calls[0].json.enroll).toBe(true);
    expect(calls[0].timeoutMs).toBe(120_000);
    expect(calls[0].url).toBe('https://whiz.test/api/automation/clients/ghl-customer');
    expect(calls[0].json.dryRun).toBeUndefined();
    expect(calls[0].json.contacts).toEqual([
      { email: 'doc@example.com', first: 'Ana', last: 'Lopez', company: 'Lakeview Clinic', main: true },
      { email: 'om@example.com', first: 'Sam', last: 'de la Cruz', company: 'Lakeview Clinic', main: false },
    ]);
  });

  it('falls back to the office manager, and skips an intake with no email', async () => {
    expect(ghlContactsFrom({ office_manager_email: 'om@example.com' }, 'X')[0]!.main).toBe(true);
    const out = await step.runReal(ctx(1, { office_name: 'X' }));
    expect(out).toMatchObject({ skipped: true, reason: 'no_email' });
    expect(calls).toHaveLength(0);
  });

  it('retries a failed part, then reports it and keeps what worked', async () => {
    answer = () => ({ ...ALL, tagged: false, problems: ['tag not added'] });
    await expect(step.runReal(ctx(1))).rejects.toThrow('tag not added');
    expect(await step.runReal(ctx(3))).toMatchObject({ type_customer: true, tagged: false, problems: ['tag not added'] });
  });

  it('does not retry an email opt-out', async () => {
    answer = () => ({ ...ALL, series_active: false, email_opted_out: true, problems: ['second contact not checked'] });
    expect(await step.runReal(ctx(1))).toMatchObject({ enrolled: true, series_active: false });
  });

  it('retries when it is not known whether they opted out', async () => {
    answer = () => ({ ...ALL, series_active: false, email_opted_out: null, problems: ['could not read the main contact'] });
    await expect(step.runReal(ctx(1))).rejects.toThrow('could not read');
  });

  it('marks a returning client without enrolling them, and calls that done', async () => {
    answer = () => ({ ...ALL, enrolled: false, series_active: false, problems: ['second contact not checked'] });
    const returning = { ...PROFILE, existing_client: 'Yes' };
    expect(await step.runReal(ctx(1, returning))).toMatchObject({ type_customer: true, enrolled: false, returning_client: true });
    await step.runDry(ctx(1, returning));
    expect(calls.map((c) => c.json.enroll)).toEqual([false, false]);
  });

  it('skips when WhizHQ does not have the route or refuses the request; throws when it is down', async () => {
    answer = () => { throw new HttpError('x', 404, '<html>Cannot POST</html>'); };
    expect(await step.runReal(ctx())).toMatchObject({ skipped: true, reason: 'whizhq_not_deployed' });
    answer = () => { throw new HttpError('x', 400, { error: 'every contact needs one valid email' }); };
    expect(await step.runReal(ctx())).toMatchObject({ skipped: true, problems: ['every contact needs one valid email'] });
    answer = () => { throw new HttpError('boom', 500, { error: 'boom' }); };
    await expect(step.runReal(ctx(3))).rejects.toThrow('boom');
  });

  it('asks WhizHQ for a dry run in dry mode', async () => {
    expect(await step.runDry(ctx())).toMatchObject({ simulated: true, probe: 'ok' });
    expect(calls[0].json.dryRun).toBe(true);
  });
});

describe('the roll-up line', () => {
  const lines = (row: Record<string, unknown> | null) => buildWave1Content(
    { id: 'run-1', client_name: 'Lakeview Clinic', client_profile_json: {} },
    new Map(row ? [['whizhq.ghl_customer', { step_key: 'whizhq.ghl_customer', last_error: null, ...row }]] : []) as any, true,
  ).assetLines.join('\n');

  it('says what was done', () => {
    const t = lines({ status: 'succeeded', output_json: ALL });
    expect(t).toContain('<https://x.test/c1|Open contact> · type Customer, tagged customer, in the New Client OnBoarding workflow');
    expect(t).not.toContain('0.8');
    expect(t).not.toContain('↳');
  });
  it('explains a returning client, an opt-out and a new contact without asking for 0.8 by hand', () => {
    const t = (o: object) => lines({ status: 'succeeded', output_json: { ...ALL, ...o } });
    expect(t({ enrolled: false, series_active: false, returning_client: true })).toMatch(/returning client, so not put in/);
    expect(t({ series_active: false, email_opted_out: true })).toMatch(/opted out of email/);
    expect(t({ created: true })).toMatch(/merge them in ClinicWhiz before moving the deal to Closed WON, keeping this new one as the Master/);
    const both = t({ created: true, returning_client: true, email_opted_out: true });
    expect(both).toMatch(/merge them in ClinicWhiz\.$/m);
    expect(both).toMatch(/would not reach them/);
    for (const o of [{ returning_client: true }, { email_opted_out: true }, { created: true }]) expect(t(o)).not.toContain('0.8');
  });
  it('asks for what was not', () => {
    expect(lines({ status: 'succeeded', output_json: { ...ALL, tagged: false, problems: ['tag not added'] } })).toMatch(/⚠️.*\n.*Action:\* finish checklist step 0\.8 .*tag not added\./);
    expect(lines({ status: 'flagged', output_json: null, last_error: 'whizhq.ghl_customer: WhizHQ down. (HTTP 500). Safe to retry.' })).toMatch(/not updated\n.*by hand: WhizHQ down\. \(HTTP 500\)\.$/m);
  });
  it('is silent for runs made before the step existed', () => {
    expect(lines(null)).not.toContain('ClinicWhiz contact');
  });
});
