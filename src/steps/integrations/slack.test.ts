import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildClientFormPost, buildWave1Content, buildWave1RollupText, slackSteps } from './slack.js';

// The roll-up's text and blocks are built from the run as stored. A fake db
// hands back `stored.run` and `stored.steps`, and the fake callApi keeps what
// the roll-up would have posted to Slack. The pure builders above never touch
// either.
const stored = vi.hoisted(() => ({ run: {} as Record<string, any>, steps: [] as Record<string, any>[], posted: [] as any[] }));
vi.mock('../../supabase.js', () => ({
  db: () => ({
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: () => q, in: () => q, lt: () => q, order: () => q, limit: () => q,
        single: async () => ({ data: stored.run }),
        then: (ok: any, bad: any) => Promise.resolve({ data: table === 'run_steps' ? stored.steps : [] }).then(ok, bad),
      };
      return q;
    },
  }),
}));
vi.mock('../../lib/http.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/http.js')>()),
  callApi: async (_ctx: unknown, _url: string, _label: string, opts: any) => {
    stored.posted.push(opts.json);
    return { status: 200, ok: true, raw: '', body: { ok: true, ts: '1700000000.000100' } };
  },
}));

/** Flatten every block's text so assertions can look for content, not layout. */
function textOf(blocks: unknown[]): string {
  return JSON.stringify(blocks);
}

const RUN = {
  id: 'run-1',
  client_name: 'Sereno Pain Management',
  slack_channel_id: 'C123',
  client_profile_json: {
    office_name: 'Sereno Pain Management',
    nap_address: '123 Main St, Los Gatos, CA 95032',
    office_hours: 'Mon-Fri 9-5',
    detected_platform: 'WordPress', // internal bookkeeping, not a client answer
    _restricted: { doctor_mobile: '555-0100' },
  },
  raw_clientform_json: {
    'What is your office address?': '123 Main St, Los Gatos, CA 950032',
    'What are your office hours that you want listed online?': 'Mon-Fri 9-5',
    'Anything else we should know?': 'We share a suite with a physical therapist.',
    responseId: 'ACYDBN-abc123',
  },
};

describe('buildClientFormPost - the onboarding form as it lands in Slack', () => {
  it('posts the normalized answers, grouped, when normalization worked', () => {
    const post = buildClientFormPost(RUN, {
      mapped_keys: ['office_name', 'nap_address', 'office_hours'],
      unmapped: [{ raw_label: 'Anything else we should know?', raw_value: 'We share a suite with a physical therapist.', reason: 'unmapped' }],
    });
    const text = textOf(post.blocks);
    expect(post.mappedCount).toBe(3);
    expect(text).toContain('Onboarding form — Sereno Pain Management');
    expect(text).toContain('123 Main St, Los Gatos, CA 95032');
    // Unmapped answers still make it into the channel, under their own heading.
    expect(post.rawCount).toBe(1);
    expect(text).toContain('Other answers');
    expect(text).toContain('physical therapist');
    // Internal bookkeeping and sensitive values never get posted.
    expect(text).not.toContain('WordPress');
    expect(text).not.toContain('555-0100');
  });

  it('still posts every answer when the zap sends unmappable field labels', () => {
    // The failure mode from the field: Google's raw API response, keyed by
    // internal question ids. normalize_clientform throws, so there's no output.
    const run = {
      ...RUN,
      raw_clientform_json: { '18459843': 'Sereno Pain Management', '28998979': 'Mon-Fri 9-5', responseId: 'ACYDBN-abc' },
    };
    const post = buildClientFormPost(run, null);
    const text = textOf(post.blocks);
    expect(post.mappedCount).toBe(0);
    expect(post.rawCount).toBe(2); // responseId is envelope metadata, not an answer
    expect(text).toContain('Answers as submitted');
    expect(text).toContain('Mon-Fri 9-5');
    expect(text).toContain("didn't come through as question text");
    expect(text).not.toContain('ACYDBN-abc');
  });

  it('flags a submission that could not be matched to a client channel', () => {
    const post = buildClientFormPost(RUN, { mapped_keys: ['office_name'], unmapped: [] }, { unmatched: true });
    expect(textOf(post.blocks)).toContain("Couldn't match this submission to a client channel");
  });

  it('names the client from the profile when the run has no client_name', () => {
    const run = { ...RUN, client_name: null };
    const post = buildClientFormPost(run, { mapped_keys: ['office_name'], unmapped: [] });
    expect(post.fallback).toBe('Onboarding form — Sereno Pain Management');
  });

  it('says so plainly rather than posting an empty message', () => {
    const post = buildClientFormPost({ id: 'run-2', client_profile_json: {}, raw_clientform_json: {} }, null);
    expect(textOf(post.blocks)).toContain('submission arrived empty');
  });
});

describe('buildWave1Content - the client dashboard line', () => {
  const stepRows = (over: Record<string, any> = {}) =>
    new Map<string, any>(Object.entries({ 'slack.create_channel': { status: 'succeeded' }, ...over }));

  it('links the stored WhizHQ portal URL, as its own line', () => {
    const c = buildWave1Content(
      { id: 'run-1', client_name: 'Coastal Aesthetics', client_profile_json: { whizhq_portal_url: 'https://hq.example.com/p/abc123' } },
      stepRows({ 'whizhq.create_client': { status: 'succeeded' } }),
      true,
    );
    expect(c.dashboardLine).toBe('✅  *Client dashboard:*  <https://hq.example.com/p/abc123|Coastal Aesthetics dashboard>');
    // It is its own line, not smuggled into the asset list.
    expect(c.assetLines.join('\n')).not.toContain('hq.example.com');
  });

  // Typed/pasted Slack text auto-links raw URLs but does NOT render <url|label>.
  it('emits a raw URL for the copy-paste roll-up', () => {
    const c = buildWave1Content(
      { id: 'run-1', client_name: 'Coastal Aesthetics', client_profile_json: { whizhq_portal_url: 'https://hq.example.com/p/abc123' } },
      stepRows({ 'whizhq.create_client': { status: 'succeeded' } }),
      false,
    );
    expect(c.dashboardLine).toContain('https://hq.example.com/p/abc123');
    expect(c.dashboardLine).not.toContain('<https://');
  });

  it('does not claim a client exists on a dry run', () => {
    const c = buildWave1Content(
      { id: 'run-1', client_name: 'Coastal Aesthetics', client_profile_json: {} },
      stepRows({ 'whizhq.create_client': { status: 'simulated' } }),
      true,
    );
    expect(c.dashboardLine).toBe('🔵  *Client dashboard:*  no client created in this dry run');
  });

  it('says the client was not created, with the reason, when WhizHQ failed', () => {
    const c = buildWave1Content(
      { id: 'run-1', client_name: 'Coastal Aesthetics', client_profile_json: {} },
      stepRows({ 'whizhq.create_client': { status: 'flagged', last_error: 'Invalid automation key' } }),
      true,
    );
    expect(c.dashboardLine).toBe('⚠️  *Client dashboard:*  not created in WhizHQ — Invalid automation key');
  });

  // WhizHQ config unset: the steps report `skipped` and the roll-up should look
  // exactly as it did before this integration existed, not carry a dead line.
  it('shows nothing at all when the WhizHQ hand-off is skipped or absent', () => {
    const skipped = buildWave1Content(
      { id: 'run-1', client_name: 'Coastal Aesthetics', client_profile_json: {} },
      stepRows({ 'whizhq.create_client': { status: 'skipped' } }),
      true,
    );
    expect(skipped.dashboardLine).toBe('');

    const absent = buildWave1Content({ id: 'run-1', client_name: 'Coastal Aesthetics', client_profile_json: {} }, stepRows(), true);
    expect(absent.dashboardLine).toBe('');
  });
});

describe('buildWave1Content - website block for custom and AI-made sites', () => {
  const rows = () => new Map<string, any>([['slack.create_channel', { status: 'succeeded' }]]);
  const run = (profile: Record<string, any>) => ({ id: 'run-w', client_name: 'Promessa Health', slack_channel_id: 'C1', client_profile_json: profile });

  it('says custom code, likely AI-generated, with the signs, hosting and forms', () => {
    const c = buildWave1Content(run({
      detected_platform: 'Custom code (no CMS)',
      detected_hosting: 'Netlify',
      detected_ai_built: 'likely',
      detected_ai_signs: ['All CSS and JavaScript is pasted into the page itself', 'Code blocks named like patches'],
      detected_forms: [
        { purpose: 'Email sign-up', label: 'vip-list', handler: 'Netlify Forms', inPopup: false, embedded: false },
        { purpose: 'Contact', label: 'Contact Us form', handler: 'Netlify Forms', inPopup: true, embedded: false },
      ],
      detected_dead_widgets: ['5 input fields outside any form, button disabled: "available after Wix integration"'],
    }), rows(), true);
    const text = c.platformLine;
    expect(text).toContain('custom code, no CMS, likely AI-generated (hosted on Netlify)');
    expect(text).toContain('Why it looks AI-generated');
    expect(text).toContain('◦ Code blocks named like patches');
    expect(text).toContain('Email sign-up via Netlify Forms; Contact (pop-up) via Netlify Forms');
    expect(text).toContain('Not a working form: 5 input fields');
    expect(text).toContain('find out who receives these form submissions today (Netlify Forms emails whoever owns the Netlify account)');
    expect(text).not.toContain('unknown');
  });

  it('names an AI site builder', () => {
    const c = buildWave1Content(run({ detected_platform: 'Lovable', detected_hosting: 'Lovable', detected_forms: [] }), rows(), true);
    expect(c.platformLine).toContain('built with Lovable, an AI site builder');
    expect(c.platformLine).toContain('Forms: none found on the home page');
  });

  it('leaves a run from before form detection unchanged', () => {
    const c = buildWave1Content(run({ detected_platform: 'unknown' }), rows(), true);
    expect(c.platformLine).toBe('⚠️  *Website:* platform unknown — confirm manually');
  });

  it('adds no form action for forms that already go to GHL or a WordPress plugin', () => {
    const c = buildWave1Content(run({
      detected_platform: 'WordPress', detected_wp_builder: 'Elementor', mmw_take_in_house: true, detected_hosting: 'Kinsta',
      detected_forms: [{ purpose: 'Contact', label: null, handler: 'GoHighLevel', inPopup: false, embedded: true }],
    }), rows(), true);
    expect(c.platformLine).toContain('• Hosting: Kinsta');
    expect(c.platformLine).toContain('Contact (embedded) via GoHighLevel');
    expect(c.platformLine).not.toContain('Action');
  });
});

describe('buildWave1Content - returning clients', () => {
  const OLD_CHANNEL = 'C0A74B923P0';
  const OLD_FOLDER = '1BXEVtSSsbqJFf4SIRAGjR25OP8yKzRz2';
  const rows = (over: Record<string, any> = {}) =>
    new Map<string, any>(Object.entries({
      'slack.create_channel': { status: 'succeeded' },
      'drive.create_folders': { status: 'succeeded', output_json: { reused: true, root_folder_id: OLD_FOLDER, folder_name: 'Venice Kim- O Wellness' } },
      ...over,
    }));
  const returningRun = (profile: Record<string, any> = {}) => ({
    id: 'run-9',
    client_name: 'O Aesthetics & Wellness',
    slack_channel_id: OLD_CHANNEL,
    drive_root_folder_id: OLD_FOLDER,
    client_profile_json: {
      existing_client: 'Yes',
      existing_slack_channel_link: `https://medicalmarketingwhiz1.slack.com/archives/${OLD_CHANNEL}`,
      existing_drive_folder_link: `https://drive.google.com/drive/folders/${OLD_FOLDER}`,
      ...profile,
    },
  });

  it('adds nothing for an ordinary new client', () => {
    const c = buildWave1Content({ id: 'run-1', client_name: 'Coastal Aesthetics', slack_channel_id: 'C999', client_profile_json: {} }, rows({ 'drive.create_folders': { status: 'succeeded', output_json: {} } }), true);
    expect(c.returningLines).toEqual([]);
    expect(c.assetLines[0]).toContain('this channel');
    expect(c.assetLines[0]).not.toContain('reused');
  });

  it('says what it reused when the form gave both links', () => {
    const c = buildWave1Content(returningRun(), rows(), true);
    const text = c.returningLines.join('\n');
    expect(c.returningLines[0]).toBe('⚠️  *Returning client*');
    expect(text).toContain('existing MMW client');
    expect(text).toContain('Reused the existing Slack channel');
    expect(text).toContain('Reused the existing Google Drive folder "Venice Kim- O Wellness"');
    expect(text).not.toContain('No existing');
    expect(c.assetLines.join('\n')).toContain('this channel (existing, reused)');
    expect(c.assetLines.join('\n')).toContain('Open existing Drive folder');
  });

  it('does not call the channel the zap just made an existing one (Nov 2026 bug)', () => {
    // What two new clients' runs stored: the AI mapper had filed the zap's own
    // slack_channel_id as the "existing channel" answer.
    const c = buildWave1Content(
      {
        id: 'run-11',
        client_name: 'Promessa Health',
        slack_channel_id: 'C0CL6LB1STF',
        raw_intake_json: { 'Name Of Office': 'Promessa Health', slack_channel_id: 'C0CL6LB1STF' },
        client_profile_json: { existing_slack_channel_link: 'C0CL6LB1STF' },
      },
      rows({ 'drive.create_folders': { status: 'succeeded', output_json: {} } }),
      true,
    );
    expect(c.returningLines).toEqual([]);
    expect(c.assetLines[0]).toContain('this channel');
    expect(c.assetLines[0]).not.toContain('reused');
  });

  it('names the extra channel Zapier made, so it can be archived', () => {
    const c = buildWave1Content(returningRun({ zap_created_channel_id: 'C0CANTAD77S' }), rows(), true);
    expect(c.returningLines.join('\n')).toContain('Zapier also created a new channel (<#C0CANTAD77S>)');
  });

  it('warns when a returning client gave no links, or ones it could not read', () => {
    const noLinks = buildWave1Content(
      { id: 'run-9', client_name: 'O Aesthetics & Wellness', slack_channel_id: 'C0CANTAD77S', client_profile_json: { existing_client: 'yes' } },
      rows({ 'drive.create_folders': { status: 'succeeded', output_json: {} } }),
      true,
    );
    const text = noLinks.returningLines.join('\n');
    expect(text).toContain('No existing Slack channel link was given');
    expect(text).toContain('No existing Drive folder link was given');

    const badLink = buildWave1Content(
      { ...returningRun({ existing_slack_channel_link: '#candela--venice-kim' }), slack_channel_id: 'C0CANTAD77S' },
      rows(),
      true,
    );
    expect(badLink.returningLines.join('\n')).toContain(`Couldn't read the Slack channel answer "#candela--venice-kim"`);
  });

  it('flags a possible returning client from an earlier run even when the form said nothing', () => {
    const c = buildWave1Content(
      { id: 'run-10', client_name: 'O Aesthetics & Wellness', slack_channel_id: 'C123NEWONE', client_profile_json: {} },
      rows({ 'drive.create_folders': { status: 'succeeded', output_json: {} } }),
      true,
      { id: 'f3c85f4a', client_name: 'O Aesthetics & Wellness', created_at: '2026-10-16T13:36:24+00:00', website_url: null },
    );
    const text = c.returningLines.join('\n');
    expect(c.returningLines[0]).toBe('⚠️  *Possible returning client*');
    expect(text).toContain('on 2026-10-16 (run `f3c85f4a`)');
    expect(text).toContain('did NOT mark it as existing');
  });
});

describe('buildWave1Content - MX records and tracking on the stack lines', () => {
  const run = { id: 'run-1', client_name: 'Dermagnify', domain: 'dermagnifypx.com', client_profile_json: {} };
  const lines = (steps: Record<string, any>) =>
    buildWave1Content(run, new Map<string, any>(Object.entries(steps)), true).stackLines;
  const dnsLine = (steps: Record<string, any>) => lines(steps).find((l) => l.includes('DNS (Mailgun records)'))!;
  const dns = (mx: Record<string, any>) => ({ status: 'succeeded', output_json: { dmarc: { action: 'added', policy: 'none' }, mx } });

  it('says the MX records were written', () => {
    expect(dnsLine({ 'dns.mailgun_records': dns({ action: 'switched_to_mx' }) })).toBe('✅  DNS (Mailgun records) + DMARC `p=none` + MX');
  });

  it('passes on why the MX records were not written', () => {
    const line = dnsLine({ 'dns.mailgun_records': dns({ action: 'blocked', warning: 'MX records NOT written: a.com forwards email for info' }) });
    expect(line).toContain('⚠️ MX records NOT written: a.com forwards email for info');
  });

  it('warns when Mailgun verified the domain but sees no valid MX', () => {
    const line = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'succeeded', output_json: { verified: true, mx_valid: false, mx_warning: 'Mailgun does not see valid MX records on mg.a.com' } },
    });
    expect(line).toContain('+ MX ⚠️ Mailgun does not see valid MX records on mg.a.com');
  });

  it('stays calm while DNS is still propagating', () => {
    const line = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'succeeded', output_json: { verified: false, state: 'unverified', mx_valid: false, mx_warning: 'x' } },
    });
    expect(line).toBe('✅  DNS (Mailgun records) + DMARC `p=none` + MX (MX not confirmed by Mailgun yet)');
  });

  it('warns when Mailgun verified the domain but its signing DKIM keys are not in DNS', () => {
    const line = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'succeeded', output_json: { verified: true, mx_valid: true, dkim_valid: false, dkim_warning: 'Mailgun does not see valid DKIM records on mg.a.com: CNAME pdk2._domainkey.mg.a.com (unknown).' } },
    });
    expect(line).toBe('✅  DNS (Mailgun records) + DMARC `p=none` + MX ⚠️ Mailgun does not see valid DKIM records on mg.a.com: CNAME pdk2._domainkey.mg.a.com (unknown).');
  });

  it('carries both warnings when MX and DKIM are both missing on a verified domain', () => {
    const line = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'succeeded', output_json: { verified: true, mx_valid: false, mx_warning: 'MX problem.', dkim_valid: false, dkim_warning: 'DKIM problem.' } },
    });
    expect(line).toBe('✅  DNS (Mailgun records) + DMARC `p=none` + MX ⚠️ MX problem. ⚠️ DKIM problem.');
  });

  it('says nothing about DKIM when mailgun.verify did not succeed', () => {
    const line = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'flagged', output_json: { verified: true, dkim_valid: false, dkim_warning: 'x' } },
    });
    expect(line).not.toContain('⚠️');
  });

  it('says nothing about DKIM while the domain is unverified, or on runs from before the check', () => {
    const unverified = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'succeeded', output_json: { verified: false, mx_valid: false, dkim_valid: false, dkim_warning: 'x' } },
    });
    expect(unverified).not.toContain('DKIM');
    const older = dnsLine({
      'dns.mailgun_records': dns({ action: 'switched_to_mx' }),
      'mailgun.verify': { status: 'succeeded', output_json: { verified: true, mx_valid: true } },
    });
    expect(older).toBe('✅  DNS (Mailgun records) + DMARC `p=none` + MX');
  });

  it('shows the tracking line only for runs that have the step', () => {
    expect(lines({}).some((l) => l.includes('Mailgun tracking settings'))).toBe(false);
    const withStep = lines({ 'mailgun.tracking': { status: 'succeeded', output_json: {} } });
    expect(withStep).toContain('✅  Mailgun tracking settings: click off, opens on, unsubscribe off; tracking switches to https once Mailgun issues its certificate');
    const https = lines({ 'mailgun.tracking': { status: 'succeeded', output_json: {} }, 'mailgun.tracking_https': { status: 'succeeded', output_json: {} } });
    expect(https).toContain('✅  Mailgun tracking settings: click off, opens on, unsubscribe off, https');
  });
});

describe('buildWave1Content - DMARC on the DNS line', () => {
  const run = { id: 'run-1', client_name: 'Dermagnify', domain: 'dermagnifypx.com', client_profile_json: {} };
  const dnsLine = (dnsRow: Record<string, any>) =>
    buildWave1Content(run, new Map<string, any>(Object.entries({ 'dns.mailgun_records': dnsRow })), true)
      .stackLines.find((l) => l.includes('DNS (Mailgun records)'))!;

  it('says DMARC was published, with its policy', () => {
    const line = dnsLine({ status: 'succeeded', output_json: { dmarc: { action: 'added', policy: 'none' } } });
    expect(line).toBe('✅  DNS (Mailgun records) + DMARC `p=none`');
  });

  it('says an existing DMARC record was kept, and passes on a problem with it', () => {
    const kept = dnsLine({ status: 'succeeded', output_json: { dmarc: { action: 'kept_existing', policy: 'reject' } } });
    expect(kept).toContain('+ DMARC (existing record kept, `p=reject`)');

    const broken = dnsLine({ status: 'succeeded', output_json: { dmarc: { action: 'kept_existing', warning: 'has 2 DMARC records' } } });
    expect(broken).toContain('⚠️ has 2 DMARC records');
  });

  it('claims nothing about DMARC for a run from before the step wrote it, or one that failed', () => {
    expect(dnsLine({ status: 'succeeded', output_json: { added: 5 } })).toBe('✅  DNS (Mailgun records)');
    expect(dnsLine({ status: 'flagged', last_error: 'setHosts failed', output_json: null })).not.toContain('DMARC');
  });
});

describe('buildWave1Content - GHL sub-account action lines', () => {
  const run = { id: 'run-1', client_name: 'Coastal Aesthetics', ghl_location_id: 'LOC123', client_profile_json: {} };
  const steps = new Map<string, any>(Object.entries({ 'ghl.provision_subaccount': { status: 'succeeded' } }));

  it('tells the team to turn on HIPAA, linking the Manage Client page', () => {
    const lines = buildWave1Content(run, steps, true).assetLines.join('\n');
    expect(lines).toContain('turn on *HIPAA*');
    expect(lines).toContain('<https://app.medicalmarketingwhiz.com/accounts/detail/LOC123|Manage Client>');
    // HIPAA first (one click), then the A2P line (days of waiting).
    expect(lines.indexOf('HIPAA')).toBeLessThan(lines.indexOf('A2P'));
  });

  it('uses a raw URL in the copy-paste roll-up', () => {
    const lines = buildWave1Content(run, steps, false).assetLines.join('\n');
    expect(lines).toContain('https://app.medicalmarketingwhiz.com/accounts/detail/LOC123');
    expect(lines).not.toContain('<https://app.medicalmarketingwhiz.com/accounts/detail/');
  });

  it('says nothing about HIPAA when there is no sub-account', () => {
    const lines = buildWave1Content({ ...run, ghl_location_id: undefined }, steps, true).assetLines.join('\n');
    expect(lines).not.toContain('HIPAA');
  });
});

describe('Wave 1 roll-up - connecting the Mailgun domain in ClinicWhiz', () => {
  const run = { id: 'run-1', client_name: 'The Young Lab', domain: 'theyounglabpx.com', client_profile_json: {} };
  const verify = (output: Record<string, any>, status = 'succeeded') => ({ status, output_json: output });
  const STEPS = {
    'namecheap.purchase_domain': { status: 'succeeded', output_json: { domain: 'theyounglabpx.com' } },
    'dns.ghl_records': { status: 'succeeded', output_json: {} },
    'mailgun.verify': verify({ domain: 'mg.theyounglabpx.com', state: 'active', verified: true, mx_valid: true, dkim_valid: true }),
    'warmup.enroll': { status: 'succeeded', output_json: {} },
  };
  const lines = (steps: Record<string, any>) => buildWave1Content(run, new Map<string, any>(Object.entries(steps)), true).stackLines;
  const action = (steps: Record<string, any>) => lines(steps).find((l) => l.includes('Email Services'));

  it('says Tyler connects the domain, how, and to stay out of Dedicated Domains', () => {
    const line = action(STEPS)!;
    expect(line).toMatch(/^ {8}↳ \*Action:\* for Tyler, since it needs MMW's Mailgun API key: connect \*mg\.theyounglabpx\.com\* as this client's ClinicWhiz \(GHL\) sending domain\. /);
    // The agency view, not the sub-account's own "+ Add Service" (no Mailgun there).
    expect(line).toContain('In the *agency* view open <https://app.medicalmarketingwhiz.com/settings/email_services|Settings → Email Services> → *Sub-account Settings* tab, search for this client, click its pencil icon, choose *Mailgun*, enter the API key, pick *mg.theyounglabpx.com* and Save. The sub-account then shows it as its default provider.');
    expect(line).not.toContain('Add Service');
    expect(line).not.toContain('popup');
    expect(line).toContain('Do NOT use *Dedicated Domains*: that registers the domain in LeadConnector\'s own Mailgun, which fails because the domain already lives in MMW\'s Mailgun.');
    expect(line).toContain("Until it is connected, the sub-account sends from LeadConnector's shared sender.");
    expect(line).not.toContain('once Mailgun shows it verified');
    expect(line).not.toContain('—');
  });

  it('sits right under the verification line, above the warmup line', () => {
    const all = lines(STEPS);
    const at = all.findIndex((l) => l.includes('Email Services'));
    expect(all[at - 1]).toBe('✅  Mailgun verification: verified');
    expect(all[at + 1]).toContain('Inbox warmup');
  });

  it('says to wait for verification while DNS is still propagating', () => {
    const line = action({ ...STEPS, 'mailgun.verify': verify({ domain: 'mg.theyounglabpx.com', state: 'unverified', verified: false }) })!;
    expect(line).toContain("connect *mg.theyounglabpx.com* as this client's ClinicWhiz (GHL) sending domain, once Mailgun shows it verified.");
  });

  it('falls back to mg.<purchased domain> when the verify output has no domain', () => {
    expect(action({ ...STEPS, 'mailgun.verify': verify({ state: 'active', verified: true }) })).toContain('pick *mg.theyounglabpx.com* and Save');
  });

  it('says nothing when verification did not succeed or did not run', () => {
    for (const status of ['flagged', 'failed', 'simulated', 'skipped', 'pending']) {
      expect(action({ ...STEPS, 'mailgun.verify': verify({ domain: 'mg.theyounglabpx.com', verified: true }, status) })).toBeUndefined();
    }
    const { 'mailgun.verify': _gone, ...withoutVerify } = STEPS;
    expect(action(withoutVerify)).toBeUndefined();
  });

  it('says nothing when there is no domain to name', () => {
    const steps = { 'mailgun.verify': verify({ state: 'active', verified: true }) };
    expect(buildWave1Content({ ...run, domain: undefined }, new Map<string, any>(Object.entries(steps)), true).stackLines.some((l) => l.includes('Email Services'))).toBe(false);
  });

  describe('as posted and as copy-paste text', () => {
    beforeEach(() => {
      stored.run = { ...run, slack_channel_id: 'C123' };
      stored.steps = Object.entries(STEPS).map(([step_key, row]) => ({ step_key, last_error: null, ...row }));
      stored.posted.length = 0;
      vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
    });
    afterEach(() => vi.unstubAllEnvs());

    it('is in the copy-paste roll-up text', async () => {
      const text = await buildWave1RollupText('run-1');
      expect(text).toContain("↳ *Action:* for Tyler, since it needs MMW's Mailgun API key: connect *mg.theyounglabpx.com* as this client's ClinicWhiz (GHL) sending domain.");
      // Copy-paste text carries the raw URL: typed Slack text does not render <url|label>.
      expect(text).toContain('In the *agency* view open https://app.medicalmarketingwhiz.com/settings/email_services → *Sub-account Settings* tab');
      expect(text).not.toContain('<https://app.medicalmarketingwhiz.com/settings/email_services|');
      expect(text).toContain('Do NOT use *Dedicated Domains*');
    });

    it('is in the Domain & email stack block of the posted roll-up', async () => {
      const step = slackSteps.find((s) => s.key === 'slack.wave1_rollup')!;
      const out = await step.runReal({ run: { id: 'run-1' }, mode: 'live', attempt: 1, logEvent: async () => {} } as any);
      expect(out.posted).toBe(true);
      const blocks = stored.posted[0].blocks as any[];
      const stack = blocks.find((b) => b.type === 'section' && String(b.text?.text).includes('*Domain & email stack*'));
      expect(stack.text.text).toContain("↳ *Action:* for Tyler, since it needs MMW's Mailgun API key: connect *mg.theyounglabpx.com* as this client's ClinicWhiz (GHL) sending domain.");
      expect(stack.text.text).toContain('open <https://app.medicalmarketingwhiz.com/settings/email_services|Settings → Email Services> → *Sub-account Settings* tab');
    });
  });
});
