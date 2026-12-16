import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StepContext } from '../../types.js';
import { mailgunSteps, mxStatus, dkimStatus, signingDkim, readTracking, trackingDiff, toggleDiff, trackingHost, trackingCnameValid, TRACKING_STANDARD, HTTPS_POLL_ATTEMPTS } from './mailgun.js';

// Mailgun is reached through callApi; record each call and answer from a fake domain.
const mg = vi.hoisted(() => ({
  calls: [] as { method: string; url: string; form?: Record<string, string> }[],
  tracking: { click: true as boolean | string, open: true, unsubscribe: true },
  webScheme: 'http',
  receiving: [] as { record_type: string; value: string; valid: string }[],
  sending: [] as { record_type: string; name: string; value: string; valid: string; is_active?: boolean }[],
  state: 'active',
  ignoreWrites: false,
  verifyBare: false,
  cert: 'none' as string,
  certError: null as string | null,
  issueOnPost: 'processing',
  webPrefix: undefined as string | undefined,
}));
vi.mock('../../lib/http.js', () => ({
  callApi: async (_ctx: unknown, url: string, _label: string, opts: { method?: string; form?: Record<string, string> } = {}) => {
    const method = opts.method ?? 'GET';
    mg.calls.push({ method, url, form: opts.form });
    const path = new URL(url).pathname;
    let body: unknown = {};
    let status = 200;
    if (method === 'PUT' && !mg.ignoreWrites) {
      const which = path.match(/\/tracking\/(click|open|unsubscribe)$/)?.[1] as 'click' | 'open' | 'unsubscribe' | undefined;
      if (which) mg.tracking[which] = opts.form!.active === 'true';
      else if (path.startsWith('/v4/domains/') && opts.form?.web_scheme) mg.webScheme = opts.form.web_scheme;
      else if (/^\/v2\/x509\/[^/]+$/.test(path)) mg.cert = mg.issueOnPost;
    }
    if (method === 'POST' && /^\/v2\/x509\/[^/]+$/.test(path)) { mg.cert = mg.issueOnPost; status = 202; body = { message: 'Received', location: path + '/status' }; }
    if (/^\/v2\/x509\/[^/]+\/status$/.test(path)) {
      if (mg.cert === 'none') { status = 404; body = { Description: 'not found' }; }
      else body = { status: mg.cert, error: mg.certError };
    }
    if (path.endsWith('/tracking')) {
      body = { tracking: { click: { active: mg.tracking.click }, open: { active: mg.tracking.open }, unsubscribe: { active: mg.tracking.unsubscribe } } };
    } else if (path.endsWith('/verify') || /^\/v3\/domains\/[^/]+$/.test(path)) {
      body = path.endsWith('/verify') && mg.verifyBare
        ? { domain: { state: mg.state } }
        : { domain: { state: mg.state, web_scheme: mg.webScheme, ...(mg.webPrefix ? { web_prefix: mg.webPrefix } : {}) }, receiving_dns_records: mg.receiving, sending_dns_records: mg.sending };
    }
    return { status, ok: true, body, raw: JSON.stringify(body) };
  },
}));
vi.mock('../../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../config.js')>();
  return { ...real, config: { ...real.config, mailgun: { apiKey: () => 'test-key', region: () => 'us' } } };
});

const step = (key: string) => mailgunSteps.find((s) => s.key === key)!;
function ctxFor(): StepContext & { events: any[] } {
  const events: any[] = [];
  return {
    run: { id: 'run-1', domain: 'dermagnifypx.com', client_profile_json: {} },
    step: {}, mode: 'live', attempt: 1, events,
    logEvent: async (e: unknown) => { events.push(e); },
  } as unknown as StepContext & { events: any[] };
}
const writes = () => mg.calls.filter((c) => c.method === 'PUT');
const MX_OK = [
  { record_type: 'MX', value: 'mxa.mailgun.org', valid: 'valid' },
  { record_type: 'MX', value: 'mxb.mailgun.org', valid: 'valid' },
];
const SPF = { record_type: 'TXT', name: 'mg.dermagnifypx.com', value: 'v=spf1 include:mailgun.org ~all', valid: 'valid' };
const TRACK = { record_type: 'CNAME', name: 'email.mg.dermagnifypx.com', value: 'mailgun.org', valid: 'valid' };
/** A domain the engine made: one TXT key, which Mailgun signs with. */
const TXT_KEY = { record_type: 'TXT', name: 'k1._domainkey.mg.dermagnifypx.com', value: 'k=rsa; p=MIGf', valid: 'valid', is_active: true };
/** A domain on automatic sender security: an unused TXT key plus the two CNAME keys Mailgun rotates between. */
const ASS = (pdk2Valid = 'valid') => [
  SPF,
  { record_type: 'TXT', name: 'smtp._domainkey.mg.dermagnifypx.com', value: 'k=rsa; p=MIGf', valid: 'unknown', is_active: false },
  { record_type: 'CNAME', name: 'pdk1._domainkey.mg.dermagnifypx.com', value: 'pdk1._domainkey.abc.dkim3.us.mgsend.org', valid: 'valid', is_active: true },
  { record_type: 'CNAME', name: 'pdk2._domainkey.mg.dermagnifypx.com', value: 'pdk2._domainkey.abc.dkim3.us.mgsend.org', valid: pdk2Valid, is_active: true },
  TRACK,
];

beforeEach(() => {
  mg.calls.length = 0;
  mg.tracking = { click: true, open: true, unsubscribe: true };
  mg.webScheme = 'http';
  mg.receiving = MX_OK;
  mg.sending = [SPF, TXT_KEY, TRACK];
  mg.state = 'active';
  mg.ignoreWrites = false;
  mg.verifyBare = false;
  mg.cert = 'none';
  mg.certError = null;
  mg.issueOnPost = 'processing';
  mg.webPrefix = undefined;
});

describe('mailgun.tracking - the MMW tracking standard', () => {
  it('is click off, opens on, unsubscribe off, https', () => {
    expect(TRACKING_STANDARD).toEqual({ click: false, open: true, unsubscribe: false, web_scheme: 'https' });
  });

  it('turns click tracking and unsubscribes off on a new domain, and leaves the rest alone', async () => {
    const out = await step('mailgun.tracking').runReal(ctxFor());
    expect(writes().map((c) => [new URL(c.url).pathname, c.form])).toEqual([
      ['/v3/domains/mg.dermagnifypx.com/tracking/click', { active: 'false' }],
      ['/v3/domains/mg.dermagnifypx.com/tracking/unsubscribe', { active: 'false' }],
    ]);
    expect(out).toMatchObject({ domain: 'mg.dermagnifypx.com', changed: ['click', 'unsubscribe'], after: { click: false, open: true, unsubscribe: false, web_scheme: 'http' } });
  });

  it('fixes html-only click tracking and opens that are off, and never touches the protocol', async () => {
    mg.tracking = { click: 'htmlonly', open: false, unsubscribe: false };
    mg.webScheme = 'https';
    const out = await step('mailgun.tracking').runReal(ctxFor());
    expect(writes().map((c) => [new URL(c.url).pathname, c.form])).toEqual([
      ['/v3/domains/mg.dermagnifypx.com/tracking/click', { active: 'false' }],
      ['/v3/domains/mg.dermagnifypx.com/tracking/open', { active: 'true' }],
    ]);
    expect(out.changed).toEqual(['click', 'open']);
    expect(mg.webScheme).toBe('https');
  });

  it('succeeds on an http domain: the protocol is mailgun.tracking_https\'s job', async () => {
    mg.tracking = { click: false, open: true, unsubscribe: false };
    mg.webScheme = 'http';
    const out = await step('mailgun.tracking').runReal(ctxFor());
    expect(writes()).toEqual([]);
    expect(out.changed).toEqual([]);
    expect(toggleDiff({ click: false, open: true, unsubscribe: false, web_scheme: 'http' })).toEqual([]);
  });

  it('writes nothing on a domain already at the standard (safe to re-run)', async () => {
    mg.tracking = { click: false, open: true, unsubscribe: false };
    const out = await step('mailgun.tracking').runReal(ctxFor());
    expect(writes()).toEqual([]);
    expect(out.changed).toEqual([]);
  });

  it('fails when Mailgun still shows the old settings after the update', async () => {
    mg.ignoreWrites = true;
    await expect(step('mailgun.tracking').runReal(ctxFor())).rejects.toThrow(/still off the standard.*click=true/);
  });

  it('dry run reads, reports the differences and writes nothing', async () => {
    const out = await step('mailgun.tracking').runDry(ctxFor());
    expect(writes()).toEqual([]);
    expect(mg.calls.some((c) => c.url.endsWith('/v3/domains/mg.dermagnifypx.com/tracking'))).toBe(true);
    expect(out).toMatchObject({ simulated: true, would_change: ['click: true -> false', 'unsubscribe: true -> false'] });
  });

  it('treats a setting it cannot read as off the standard', () => {
    expect(trackingDiff(readTracking({}, {}))).toEqual(['click', 'open', 'unsubscribe', 'web_scheme']);
    expect(readTracking({ tracking: { click: { active: 'no' }, open: { active: 'yes' }, unsubscribe: { active: false } } }, { domain: { web_scheme: 'http' } }))
      .toEqual({ click: false, open: true, unsubscribe: false, web_scheme: 'http' });
  });

  it('runs right after the domain is created', () => {
    expect(step('mailgun.tracking').dependsOn).toEqual(['mailgun.add_domain']);
    expect(step('mailgun.tracking').safetyClass).toBe('reversible-write');
  });
});

describe('mailgun.tracking_https - certificate first, then https', () => {
  const HOST = 'email.mg.dermagnifypx.com';
  const paths = () => mg.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
  const schemeWrites = () => writes().filter((c) => c.form?.web_scheme);

  it('requests the certificate for the tracking host when there is none, and keeps http meanwhile', async () => {
    await expect(step('mailgun.tracking_https').runReal(ctxFor())).rejects.toThrow(/waiting \(1\/45\): requested a certificate for email\.mg\.dermagnifypx\.com/);
    expect(paths()).toContain(`POST /v2/x509/${HOST}`);
    expect(schemeWrites()).toEqual([]);
  });

  it('waits while Mailgun is issuing it', async () => {
    mg.cert = 'processing';
    await expect(step('mailgun.tracking_https').runReal(ctxFor())).rejects.toThrow(/still issuing/);
    expect(paths().filter((p) => p.startsWith('POST'))).toEqual([]);
    expect(schemeWrites()).toEqual([]);
  });

  it('switches to https once the certificate is active, and reads it back', async () => {
    mg.cert = 'active';
    const out = await step('mailgun.tracking_https').runReal(ctxFor());
    expect(schemeWrites().map((c) => [new URL(c.url).pathname, c.form])).toEqual([['/v4/domains/mg.dermagnifypx.com', { web_scheme: 'https' }]]);
    expect(out).toEqual({ domain: 'mg.dermagnifypx.com', tracking_host: HOST, certificate: 'active', web_scheme: 'https', changed: ['web_scheme'] });
  });

  it('writes nothing on a domain already on https with an active certificate (safe to re-run)', async () => {
    mg.cert = 'active';
    mg.webScheme = 'https';
    const out = await step('mailgun.tracking_https').runReal(ctxFor());
    expect(writes()).toEqual([]);
    expect(out.changed).toEqual([]);
  });

  it('fails when Mailgun does not take the https setting', async () => {
    mg.cert = 'active';
    mg.ignoreWrites = true;
    await expect(step('mailgun.tracking_https').runReal(ctxFor())).rejects.toThrow(/still shows web_scheme=http/);
  });

  it('does not ask for a certificate before the tracking CNAME resolves; re-verifies instead', async () => {
    mg.sending = [SPF, TXT_KEY, { ...TRACK, valid: 'unknown' }];
    await expect(step('mailgun.tracking_https').runReal(ctxFor())).rejects.toThrow(/does not see the tracking CNAME/);
    expect(paths()).toContain('PUT /v3/domains/mg.dermagnifypx.com/verify');
    expect(paths().filter((p) => p.includes('/v2/x509/') && !p.endsWith('/status'))).toEqual([]);
  });

  it('says plainly on its last check that the domain stays on http', async () => {
    mg.cert = 'processing';
    const ctx = ctxFor();
    (ctx as any).attempt = HTTPS_POLL_ATTEMPTS;
    await expect(step('mailgun.tracking_https').runReal(ctx)).rejects.toThrow(/still uses http tracking after 45 checks.*Retry this step/);
  });

  it('puts a domain on https without an active certificate back on http, and renews an expired one', async () => {
    mg.cert = 'expired';
    mg.webScheme = 'https';
    const ctx = ctxFor();
    await expect(step('mailgun.tracking_https').runReal(ctx)).rejects.toThrow(/had expired; asked Mailgun to renew it/);
    expect(mg.webScheme).toBe('http');
    expect(paths()).toContain(`PUT /v2/x509/${HOST}`);
    expect(ctx.events.some((e) => e.level === 'warn' && /set back to http/.test(e.parsed_error))).toBe(true);
  });

  it('asks again after a failed issue on the first check, not on every check', async () => {
    mg.cert = 'error';
    mg.certError = 'challenge failed';
    mg.issueOnPost = 'error';
    await expect(step('mailgun.tracking_https').runReal(ctxFor())).rejects.toThrow(/could not issue the certificate.*challenge failed/);
    expect(paths()).toContain(`POST /v2/x509/${HOST}`);
    mg.calls.length = 0;
    const second = ctxFor();
    (second as any).attempt = 2;
    await expect(step('mailgun.tracking_https').runReal(second)).rejects.toThrow(/could not issue/);
    expect(paths().filter((p) => p.startsWith('POST'))).toEqual([]);
  });

  it('uses the domain\'s own tracking prefix when it has one', () => {
    expect(trackingHost('mg.x.com', { domain: { web_prefix: 'track' } })).toBe('track.mg.x.com');
    expect(trackingHost('mg.x.com', { domain: {} })).toBe('email.mg.x.com');
    expect(trackingCnameValid('email.mg.dermagnifypx.com', [TRACK])).toBe(true);
    expect(trackingCnameValid('email.mg.dermagnifypx.com', [{ ...TRACK, valid: 'invalid' }])).toBe(false);
    expect(trackingCnameValid('track.mg.dermagnifypx.com', [TRACK])).toBe(false);
  });

  it('dry run reads and writes nothing', async () => {
    const out = await step('mailgun.tracking_https').runDry(ctxFor());
    expect(mg.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(out).toMatchObject({ simulated: true, tracking_host: HOST, certificate: 'none', web_scheme: 'http', tracking_cname_valid: true });
  });

  it('runs after verify and polls; nothing in Wave 1 waits on it', () => {
    const s = step('mailgun.tracking_https');
    expect(s.dependsOn).toEqual(['mailgun.verify']);
    expect(s.retryProfile).toBe('poll');
    expect(s.maxAttempts).toBe(HTTPS_POLL_ATTEMPTS);
  });
});

describe('mailgun.verify - "active" does not mean the MX records exist', () => {
  it('reports valid MX records', async () => {
    const out = await step('mailgun.verify').runReal(ctxFor());
    expect(out).toEqual({ domain: 'mg.dermagnifypx.com', state: 'active', verified: true, mx_valid: true, dkim_valid: true });
  });

  it('warns when the domain is active but an MX record is not valid', async () => {
    mg.receiving = [MX_OK[0]!, { record_type: 'MX', value: 'mxb.mailgun.org', valid: 'unknown' }];
    const ctx = ctxFor();
    const out = await step('mailgun.verify').runReal(ctx);
    expect(out).toMatchObject({ verified: true, mx_valid: false });
    expect(out.mx_warning).toContain('mxb.mailgun.org (unknown)');
    expect(ctx.events.some((e) => e.endpoint === 'mailgun.mx' && e.level === 'warn')).toBe(true);
  });

  it('mxStatus needs both records, each valid', () => {
    expect(mxStatus('mg.a.com', MX_OK).valid).toBe(true);
    expect(mxStatus('mg.a.com', [MX_OK[0]!]).valid).toBe(false);
    expect(mxStatus('mg.a.com', []).valid).toBe(false);
  });
});

describe('mailgun.verify - the DKIM keys Mailgun signs with are in DNS', () => {
  it('warns when the TXT key is not valid yet', async () => {
    mg.sending = [SPF, { ...TXT_KEY, valid: 'unknown' }, TRACK];
    const ctx = ctxFor();
    const out = await step('mailgun.verify').runReal(ctx);
    expect(out).toMatchObject({ dkim_valid: false });
    expect(out.dkim_warning).toContain('TXT `k1._domainkey.mg.dermagnifypx.com` (unknown)');
    expect(ctx.events.some((e) => e.endpoint === 'mailgun.dkim' && e.level === 'warn')).toBe(true);
  });

  it('on automatic sender security, passes on both CNAMEs and ignores the unused TXT key', async () => {
    mg.sending = ASS();
    const out = await step('mailgun.verify').runReal(ctxFor());
    expect(out).toMatchObject({ dkim_valid: true });
  });

  it('on automatic sender security, warns when one CNAME is missing', async () => {
    mg.sending = ASS('unknown');
    const ctx = ctxFor();
    const out = await step('mailgun.verify').runReal(ctx);
    expect(out).toMatchObject({ verified: true, dkim_valid: false });
    expect(out.dkim_warning).toContain('CNAME `pdk2._domainkey.mg.dermagnifypx.com` (unknown)');
    expect(out.dkim_warning).not.toContain('pdk1');
    expect(out.dkim_warning).not.toContain('smtp._domainkey');
    expect(out.dkim_warning).toContain('both have to be in DNS');
  });

  it('reads the sending records with a GET when the verify answer lacks them', async () => {
    mg.sending = ASS('unknown');
    mg.verifyBare = true;
    const out = await step('mailgun.verify').runReal(ctxFor());
    expect(mg.calls.some((c) => c.method === 'GET' && new URL(c.url).pathname === '/v3/domains/mg.dermagnifypx.com')).toBe(true);
    expect(out).toMatchObject({ mx_valid: true, dkim_valid: false });
  });

  it('signingDkim picks the CNAMEs when there are any, else the TXT key', () => {
    expect(signingDkim(ASS()).map((r) => r.name)).toEqual(['pdk1._domainkey.mg.dermagnifypx.com', 'pdk2._domainkey.mg.dermagnifypx.com']);
    expect(signingDkim([SPF, TXT_KEY, TRACK]).map((r) => r.name)).toEqual(['k1._domainkey.mg.dermagnifypx.com']);
    expect(signingDkim([SPF, TRACK])).toEqual([]);
    // A brand-new domain: its one key is inactive until verified, and still counts.
    expect(signingDkim([SPF, { ...TXT_KEY, is_active: false }]).map((r) => r.name)).toEqual(['k1._domainkey.mg.dermagnifypx.com']);
    // A rotated key: the retired one is still listed, inactive, and does not count.
    const old = { ...TXT_KEY, name: 'k0._domainkey.mg.dermagnifypx.com', is_active: false, valid: 'unknown' };
    expect(signingDkim([SPF, old, TXT_KEY]).map((r) => r.name)).toEqual(['k1._domainkey.mg.dermagnifypx.com']);
    expect(dkimStatus('mg.dermagnifypx.com', [SPF, old, TXT_KEY]).valid).toBe(true);
  });

  it('dkimStatus fails when Mailgun lists no DKIM record at all', () => {
    const st = dkimStatus('mg.a.com', [SPF, TRACK]);
    expect(st.valid).toBe(false);
    expect(st.warning).toContain('no DKIM record');
  });
});
