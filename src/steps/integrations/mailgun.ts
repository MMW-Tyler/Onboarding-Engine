import { randomBytes } from 'node:crypto';
import type { Step, StepContext } from '../../types.js';
import { db } from '../../supabase.js';
import { callApi } from '../../lib/http.js';
import { config } from '../../config.js';
import { simulated } from './util.js';

/**
 * Mailgun workers (spec section 08: mailgun.add_domain): register the client's
 * sending subdomain (mg.<run.domain>) with Mailgun. reversible-write: simulated
 * in dry-run via a read-safe probe (GET /v3/domains?limit=1).
 *
 * Base URL is region-dependent: us -> api.mailgun.net, eu -> api.eu.mailgun.net.
 * Auth is HTTP Basic with username 'api' and the MAILGUN_API_KEY as the password.
 */

function baseUrl(): string {
  const region = config.mailgun.region();
  return region === 'eu'
    ? 'https://api.eu.mailgun.net'
    : 'https://api.mailgun.net';
}

function authHeaders(): Record<string, string> {
  const credentials = Buffer.from('api:' + config.mailgun.apiKey()).toString('base64');
  return { authorization: 'Basic ' + credentials };
}

/** The sending subdomain for this run, e.g. mg.example.com */
function sendingDomain(ctx: StepContext): string {
  if (!ctx.run.domain) throw new Error('mailgun: run has no domain yet');
  return `mg.${ctx.run.domain}`;
}

// --- add_domain ---

async function addDomainReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const base = baseUrl();
  const headers = authHeaders();
  const name = sendingDomain(ctx);

  // POST /v3/domains — 409 means domain already exists; tolerate it.
  await callApi(ctx, `${base}/v3/domains`, 'mailgun.domains.create', {
    method: 'POST',
    headers,
    form: { name },
    okStatuses: [409],
  });

  // GET /v3/domains/{domain} — fetch verification state + the exact DNS records
  // (real DKIM key, SPF, tracking CNAME, inbound MX) Mailgun wants on this domain.
  const res = await callApi<any>(ctx, `${base}/v3/domains/${name}`, 'mailgun.domains.get', {
    method: 'GET',
    headers,
  });

  const sending = (res.body?.sending_dns_records ?? []) as MailgunDnsRecord[];
  const receiving = (res.body?.receiving_dns_records ?? []) as MailgunDnsRecord[];

  // Persist the records so dns.mailgun_records writes the REAL values (not a
  // placeholder DKIM). client_profile_json is the non-sensitive run scratchpad.
  const existing = (ctx.run.client_profile_json ?? {}) as Record<string, unknown>;
  await db().from('onboarding_runs').update({
    client_profile_json: { ...existing, mailgun_sending_dns: sending, mailgun_receiving_dns: receiving },
    updated_at: new Date().toISOString(),
  }).eq('id', ctx.run.id);

  return {
    domain: name,
    state: res.body?.domain?.state ?? 'unknown',
    sending_records: sending.length,
    receiving_records: receiving.length,
  };
}

/** Shape of a Mailgun DNS record from the domains API. */
export interface MailgunDnsRecord {
  record_type: string;   // 'TXT' | 'CNAME' | 'MX'
  name?: string;         // FQDN, e.g. 'mg.example.com'; absent on the receiving (MX) records
  value: string;
  priority?: string;     // present on MX records
  valid?: string;
  is_active?: boolean;   // false on a new domain's TXT key until it is verified, and on the unused TXT key of an automatic sender security domain
}

async function addDomainDry(ctx: StepContext): Promise<Record<string, unknown>> {
  const base = baseUrl();
  const headers = authHeaders();
  const name = sendingDomain(ctx);

  // Read-safe probe: list domains to confirm credentials are valid without mutating state.
  await callApi(ctx, `${base}/v3/domains?limit=1`, 'mailgun.domains.list', {
    method: 'GET',
    headers,
  });

  return simulated({ domain: name, state: 'simulated' });
}

/**
 * Create (or reset) a Mailgun SMTP credential and return its password. Used to
 * hand Warmup Inbox a sending login (info@mg.<domain>) for the assigned inbox.
 * Plain fetch (no step context) since it's called from an on-demand admin
 * endpoint, not a step run. A fresh password is set each call.
 */
export async function ensureSmtpCredential(sendingDomain: string, login: string): Promise<string> {
  const base = baseUrl();
  const headers = { ...authHeaders(), 'content-type': 'application/x-www-form-urlencoded' };
  const password = randomBytes(16).toString('hex');
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

  // Create the credential (ignore "already exists"), then PUT to set our known
  // password so we can show it for pasting.
  await fetch(`${base}/v3/domains/${sendingDomain}/credentials`, { method: 'POST', headers, body: form({ login, password }) }).catch(() => {});
  const res = await fetch(`${base}/v3/domains/${sendingDomain}/credentials/${encodeURIComponent(login)}`, { method: 'PUT', headers, body: form({ password }) });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`mailgun credential update failed (${res.status}): ${t.slice(0, 200)}`);
  }
  return password;
}

// --- verify (ask Mailgun to re-check the DNS records we wrote) ---

async function verifyDomainReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const base = baseUrl();
  const headers = authHeaders();
  const name = sendingDomain(ctx);

  // PUT /v3/domains/{domain}/verify - Mailgun re-checks DNS and flips the domain
  // to "active" once SPF/DKIM resolve. Right after we set DNS it's usually still
  // "unverified" (propagation), which is NOT a failure - we report state and let
  // the run proceed; Mailgun also keeps re-checking on its own.
  const res = await callApi<any>(ctx, `${base}/v3/domains/${name}/verify`, 'mailgun.domains.verify', {
    method: 'PUT',
    headers,
  });
  const state = res.body?.domain?.state ?? res.body?.state ?? 'unknown';
  if (state !== 'active') {
    await ctx.logEvent({ level: 'warn', endpoint: 'mailgun.domains.verify', parsed_error: `domain ${name} state=${state} (DNS may still be propagating; Mailgun will re-check)` });
  }

  // "active" only means SPF and DKIM resolved. It says nothing about the MX
  // records on mg.<domain>, and without those strict receivers reject the mail
  // (2026-11-11). So read the receiving records too and say when they are not
  // valid. It also does not say the DKIM keys Mailgun signs with are in DNS: a
  // domain on automatic sender security signs with two CNAME keys, and one
  // with only the TXT key in DNS was found failing DKIM (2026-12-07). The
  // verify response carries both lists; fall back to a GET if it does not.
  let receiving = res.body?.receiving_dns_records as MailgunDnsRecord[] | undefined;
  let sending = res.body?.sending_dns_records as MailgunDnsRecord[] | undefined;
  if (!Array.isArray(receiving) || !Array.isArray(sending)) {
    const got = await callApi<any>(ctx, `${base}/v3/domains/${name}`, 'mailgun.domains.get', { method: 'GET', headers });
    if (!Array.isArray(receiving)) receiving = (got.body?.receiving_dns_records ?? []) as MailgunDnsRecord[];
    if (!Array.isArray(sending)) sending = (got.body?.sending_dns_records ?? []) as MailgunDnsRecord[];
  }
  const mx = mxStatus(name, receiving);
  if (!mx.valid) await ctx.logEvent({ level: 'warn', endpoint: 'mailgun.mx', response_body: mx });
  const dkim = dkimStatus(name, sending);
  if (!dkim.valid) await ctx.logEvent({ level: 'warn', endpoint: 'mailgun.dkim', response_body: dkim });

  return {
    domain: name,
    state,
    verified: state === 'active',
    mx_valid: mx.valid,
    ...(mx.valid ? {} : { mx_warning: mx.warning }),
    dkim_valid: dkim.valid,
    ...(dkim.valid ? {} : { dkim_warning: dkim.warning }),
  };
}

/**
 * Are both of Mailgun's MX records in place on the sending domain? Mailgun marks
 * each receiving record valid | unknown | invalid. Anything but "valid" on any
 * MX row (or no MX rows at all) counts as not in place.
 */
export function mxStatus(sendingDomainName: string, receiving: MailgunDnsRecord[]): { valid: boolean; records: { value: string; valid: string }[]; warning?: string } {
  const rows = receiving.filter((r) => (r.record_type ?? '').toUpperCase() === 'MX');
  const records = rows.map((r) => ({ value: r.value, valid: r.valid ?? 'unknown' }));
  const valid = rows.length >= 2 && records.every((r) => r.valid === 'valid');
  if (valid) return { valid, records };
  const bad = records.filter((r) => r.valid !== 'valid').map((r) => `${r.value} (${r.valid})`).join(', ');
  return {
    valid,
    records,
    warning: `Mailgun does not see valid MX records on ${sendingDomainName}${bad ? `: ${bad}` : ''}. Without them strict receivers (Paubox, Proofpoint) reject mail from this domain.`,
  };
}

/**
 * The DKIM records Mailgun signs with. A domain on Mailgun's automatic sender
 * security signs with keys Mailgun hosts and rotates, published as two CNAMEs
 * (pdk1/pdk2._domainkey.mg.<domain> -> *.mgsend.org). Mailgun still lists a TXT
 * key for such a domain but marks it inactive and never signs with it. Both
 * CNAMEs are required, since the rotation moves signing from one to the other.
 * Every other domain signs with a TXT key. A brand-new domain's key is
 * is_active false until the domain is verified, so when no TXT key is active
 * they are all checked; when one is, only the active ones are (a key retired by
 * a rotation may still be listed after it left DNS).
 *
 * The engine creates domains without automatic sender security, so its own
 * domains have the TXT key. A domain someone made by hand in Mailgun's UI (which
 * the engine adopts on a 409) may have the CNAMEs; dns.mailgun_records writes
 * whatever Mailgun lists, so they are published either way.
 */
export function signingDkim(sending: MailgunDnsRecord[]): MailgunDnsRecord[] {
  const dkim = (sending ?? []).filter((r) => /\._domainkey\./i.test(r.name ?? ''));
  const cnames = dkim.filter((r) => (r.record_type ?? '').toUpperCase() === 'CNAME');
  if (cnames.length) return cnames;
  const active = dkim.filter((r) => r.is_active !== false);
  return active.length ? active : dkim;
}

/**
 * Are the DKIM records Mailgun signs with in place? Mailgun marks each record
 * valid | unknown | invalid. Anything but "valid" on a signing record (or none
 * listed at all) counts as not in place.
 */
export function dkimStatus(sendingDomainName: string, sending: MailgunDnsRecord[]): { valid: boolean; records: { name: string; type: string; valid: string }[]; warning?: string } {
  const rows = signingDkim(sending);
  const records = rows.map((r) => ({ name: r.name ?? '', type: (r.record_type ?? 'TXT').toUpperCase(), valid: r.valid ?? 'unknown' }));
  const valid = records.length > 0 && records.every((r) => r.valid === 'valid');
  if (valid) return { valid, records };
  const bad = records.filter((r) => r.valid !== 'valid').map((r) => `${r.type} \`${r.name}\` (${r.valid})`).join(', ');
  const cname = records.length > 1 && records.every((r) => r.type === 'CNAME');
  return {
    valid,
    records,
    warning: records.length
      ? `Mailgun does not see valid DKIM records on ${sendingDomainName}: ${bad}.${cname ? ' Mailgun signs this domain with the keys behind both DKIM CNAMEs (automatic sender security) and rotates between them, so both have to be in DNS: mail signed with a key that is not there fails DKIM.' : ' Until then its mail fails DKIM.'}`
      : `Mailgun lists no DKIM record for ${sendingDomainName}, so its mail is not signed.`,
  };
}

async function verifyDomainDry(ctx: StepContext): Promise<Record<string, unknown>> {
  const base = baseUrl();
  const headers = authHeaders();
  const name = sendingDomain(ctx);
  const res = await callApi<any>(ctx, `${base}/v3/domains/${name}`, 'mailgun.domains.get', { method: 'GET', headers });
  return simulated({ domain: name, state: res.body?.domain?.state ?? 'unknown' });
}

// --- tracking (the MMW standard for every client sending domain) ---

/**
 * Mailgun tracking standard: click tracking OFF, open tracking ON, unsubscribes
 * OFF (Lori, Nov 2026), tracking protocol https (Tyler, 2026-12-16).
 *
 * Why: Mailgun's rewritten links (click tracking) and unsubscribe links were
 * flagged by mail clients as "dangerous link", so those stay off. Open tracking
 * is a pixel, which is not flagged. A new Mailgun domain comes with click
 * tracking ON, and the engine never changed it until 2026-11-11.
 *
 * The protocol was http while the tracking host email.mg.<domain> had no TLS
 * certificate. Mailgun now issues one (Let's Encrypt, renewed on its own), and
 * https was tested end to end on mg.theyounglabpx.com on 2026-12-16. https needs
 * that certificate to be active first, and the certificate needs the tracking
 * CNAME live in DNS, so web_scheme is NOT written by mailgun.tracking (which runs
 * before DNS exists): mailgun.tracking_https does it after mailgun.verify.
 */
export const TRACKING_STANDARD = { click: false, open: true, unsubscribe: false, web_scheme: 'https' } as const;

/** The settings mailgun.tracking writes. web_scheme is mailgun.tracking_https's. */
export const TRACKING_TOGGLES = ['click', 'open', 'unsubscribe'] as const;

export interface TrackingState {
  click: boolean | 'htmlonly' | null;
  open: boolean | null;
  unsubscribe: boolean | null;
  web_scheme: string | null;
}

const asBool = (v: unknown): boolean | null =>
  v === true || v === 'true' || v === 'yes' ? true : v === false || v === 'false' || v === 'no' ? false : null;

/** Read the four settings out of GET /tracking and GET /domains/{d} bodies. */
export function readTracking(trackingBody: any, domainBody: any): TrackingState {
  const t = trackingBody?.tracking ?? {};
  const click = t.click?.active;
  return {
    click: click === 'htmlonly' ? 'htmlonly' : asBool(click),
    open: asBool(t.open?.active),
    unsubscribe: asBool(t.unsubscribe?.active),
    web_scheme: typeof domainBody?.domain?.web_scheme === 'string' ? domainBody.domain.web_scheme : null,
  };
}

/** The settings that differ from the standard (an unreadable value counts as differing). */
export function trackingDiff(state: TrackingState): (keyof TrackingState)[] {
  return (Object.keys(TRACKING_STANDARD) as (keyof TrackingState)[]).filter((k) => state[k] !== TRACKING_STANDARD[k]);
}

/** Only the click / open / unsubscribe settings that differ: what mailgun.tracking fixes. */
export function toggleDiff(state: TrackingState): (typeof TRACKING_TOGGLES)[number][] {
  return TRACKING_TOGGLES.filter((k) => state[k] !== TRACKING_STANDARD[k]);
}

async function getTracking(ctx: StepContext, name: string): Promise<TrackingState> {
  const base = baseUrl();
  const headers = authHeaders();
  const tracking = await callApi<any>(ctx, `${base}/v3/domains/${name}/tracking`, 'mailgun.tracking.get', { method: 'GET', headers });
  const domain = await callApi<any>(ctx, `${base}/v3/domains/${name}`, 'mailgun.domains.get', { method: 'GET', headers });
  return readTracking(tracking.body, domain.body);
}

async function trackingReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const base = baseUrl();
  const headers = authHeaders();
  const name = sendingDomain(ctx);

  const before = await getTracking(ctx, name);
  const changed = toggleDiff(before);

  // Write only what differs, so a re-run on a domain already at the standard
  // makes no changes at all. Never web_scheme: before 2026-12-16 this step set
  // it to http, which would undo a domain's https; mailgun.tracking_https owns it.
  for (const key of changed) {
    await callApi(ctx, `${base}/v3/domains/${name}/tracking/${key}`, `mailgun.tracking.${key}`, {
      method: 'PUT', headers, form: { active: String(TRACKING_STANDARD[key]) },
    });
  }

  // Read back: the step only succeeds when Mailgun shows the standard.
  const after = changed.length ? await getTracking(ctx, name) : before;
  const still = toggleDiff(after);
  if (still.length) {
    throw new Error(`mailgun.tracking: ${name} is still off the standard after the update: ${still.map((k) => `${k}=${after[k]}`).join(', ')}`);
  }
  return { domain: name, changed, before, after };
}

async function trackingDry(ctx: StepContext): Promise<Record<string, unknown>> {
  const name = sendingDomain(ctx);
  // The domain may not exist yet in a dry run (add_domain only simulates), so a
  // failed read is reported, not thrown.
  try {
    const before = await getTracking(ctx, name);
    const wouldChange = toggleDiff(before);
    return simulated({
      domain: name,
      current: before,
      would_change: wouldChange.map((k) => `${k}: ${before[k]} -> ${TRACKING_STANDARD[k]}`),
      note: wouldChange.length ? 'dry-run: differences reported, nothing written' : 'dry-run: already at the standard',
    });
  } catch (e) {
    const { click, open, unsubscribe } = TRACKING_STANDARD;
    return simulated({
      domain: name,
      would_set: { click, open, unsubscribe },
      note: `dry-run: could not read current tracking settings (${(e as Error).message.slice(0, 120)}); live sets the standard`,
    });
  }
}

// --- tracking_https (certificate for the tracking host, then web_scheme https) ---

/** Polls (one a minute, see retry.ts 'poll') before giving up: ~45 minutes. */
export const HTTPS_POLL_ATTEMPTS = 45;

/** The host Mailgun serves opens and clicks on: <web_prefix>.<sending domain>, "email" by default. */
export function trackingHost(sendingDomainName: string, domainBody: any): string {
  const prefix = domainBody?.domain?.web_prefix;
  return `${typeof prefix === 'string' && prefix ? prefix : 'email'}.${sendingDomainName}`;
}

/**
 * Does Mailgun see the tracking CNAME (<host> -> mailgun.org) as valid? Mailgun
 * issues the certificate with an HTTP-01 challenge through that CNAME, so asking
 * before it resolves only earns a failed validation from Let's Encrypt.
 */
export function trackingCnameValid(host: string, sending: MailgunDnsRecord[]): boolean {
  return (sending ?? []).some(
    (r) => (r.record_type ?? '').toUpperCase() === 'CNAME' && (r.name ?? '').toLowerCase() === host.toLowerCase() && r.valid === 'valid',
  );
}

type CertStatus = { status: 'none' | 'processing' | 'active' | 'expired' | 'error' | 'unknown'; error?: string | null; raw?: string };

/** Mailgun documents `status` as a string; an object's own status/state is read too rather than guessed. */
function certStatusValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.toLowerCase();
  if (raw && typeof raw === 'object') {
    const v = (raw as Record<string, unknown>).status ?? (raw as Record<string, unknown>).state;
    if (typeof v === 'string') return v.toLowerCase();
  }
  return undefined;
}

/** GET /v2/x509/{host}/status; a 404 means no certificate was ever requested. */
async function certStatus(ctx: StepContext, host: string): Promise<CertStatus> {
  const res = await callApi<any>(ctx, `${baseUrl()}/v2/x509/${host}/status`, 'mailgun.x509.status', {
    method: 'GET', headers: authHeaders(), okStatuses: [404],
  });
  if (res.status === 404) return { status: 'none' };
  const s = certStatusValue(res.body?.status);
  const e = res.body?.error;
  return {
    status: s === 'processing' || s === 'active' || s === 'expired' || s === 'error' ? s : 'unknown',
    error: typeof e === 'string' && e ? e : null,
    raw: (s ?? JSON.stringify(res.body?.status ?? null)).slice(0, 80) || 'empty',
  };
}

const lastCheck = (ctx: StepContext) => ctx.attempt >= (ctx.step?.max_attempts ?? HTTPS_POLL_ATTEMPTS);

/**
 * Not done yet: throw so the 'poll' profile re-claims the step in a minute. The
 * last attempt says plainly what is left, because the runner then flags it.
 */
function notYet(ctx: StepContext, name: string, scheme: string | null, why: string): never {
  const max = ctx.step?.max_attempts ?? HTTPS_POLL_ATTEMPTS;
  if (lastCheck(ctx)) {
    throw new Error(
      scheme === 'https'
        ? `mailgun.tracking_https: ${name} is on https tracking but its certificate is not confirmed active after ${ctx.attempt} checks: ${why}. ` +
            "Check the domain's tracking certificate in Mailgun, then retry this step."
        : `mailgun.tracking_https: ${name} still uses http tracking after ${ctx.attempt} checks: ${why}. ` +
            'Mail is unaffected (http tracking still works). Retry this step once the problem is fixed.',
    );
  }
  throw new Error(`mailgun.tracking_https: waiting (${ctx.attempt}/${max}): ${why}`);
}

async function setScheme(ctx: StepContext, name: string, scheme: 'http' | 'https'): Promise<string | null> {
  await callApi(ctx, `${baseUrl()}/v4/domains/${name}`, 'mailgun.domains.update', {
    method: 'PUT', headers: authHeaders(), form: { web_scheme: scheme },
  });
  const back = await callApi<any>(ctx, `${baseUrl()}/v3/domains/${name}`, 'mailgun.domains.get', { method: 'GET', headers: authHeaders() });
  return typeof back.body?.domain?.web_scheme === 'string' ? back.body.domain.web_scheme : null;
}

async function trackingHttpsReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const base = baseUrl();
  const headers = authHeaders();
  const name = sendingDomain(ctx);

  const dom = await callApi<any>(ctx, `${base}/v3/domains/${name}`, 'mailgun.domains.get', { method: 'GET', headers });
  const host = trackingHost(name, dom.body);
  let scheme: string | null = dom.body?.domain?.web_scheme ?? null;
  const cert = await certStatus(ctx, host);

  if (cert.status === 'active') {
    if (scheme === 'https') return { domain: name, tracking_host: host, certificate: 'active', web_scheme: 'https', changed: [] };
    const after = await setScheme(ctx, name, 'https');
    if (after !== 'https') throw new Error(`mailgun.tracking_https: ${name} still shows web_scheme=${after} after setting https`);
    return { domain: name, tracking_host: host, certificate: 'active', web_scheme: 'https', changed: ['web_scheme'] };
  }

  // https links on a host without a certificate fail in the reader's browser,
  // so a domain on https whose certificate is known to be missing, expired or
  // failed goes back to http (which always works) until it is active. Only
  // then: 'processing' can be a renewal while the old certificate still serves,
  // and 'unknown' is a status we could not read, so neither undoes a working
  // https domain.
  // Mailgun's view of the tracking CNAME. Its cached answer lags (Young Lab's
  // read Unverified while DNS was right), so it is re-verified before any
  // decision rests on it, at most once per check.
  let sending = (dom.body?.sending_dns_records ?? []) as MailgunDnsRecord[];
  let cnameOk = trackingCnameValid(host, sending);
  let reverified = false;
  const reverify = async () => {
    const v = await callApi<any>(ctx, `${base}/v3/domains/${name}/verify`, 'mailgun.domains.verify', { method: 'PUT', headers });
    sending = (v.body?.sending_dns_records ?? []) as MailgunDnsRecord[];
    cnameOk = trackingCnameValid(host, sending);
    reverified = true;
  };

  // A 404 ('none') on an https domain is only trusted while Mailgun sees the
  // tracking CNAME: if it does not, the 404 may come from a wrongly derived
  // host, and going back to http would not help a host whose CNAME is broken
  // anyway (http needs it too).
  if (scheme === 'https' && cert.status === 'none' && !cnameOk) {
    await reverify();
    if (!cnameOk) notYet(ctx, name, scheme, `Mailgun has no certificate for ${host} and does not see its tracking CNAME, so it was left on https`);
  }
  if (scheme === 'https' && (cert.status === 'none' || cert.status === 'expired' || cert.status === 'error')) {
    const after = await setScheme(ctx, name, 'http');
    if (after !== 'http') {
      throw new Error(
        `mailgun.tracking_https: ${name} is on https with certificate status ${cert.status}, and setting it back to http did not take ` +
          `(web_scheme=${after}). Tracked opens may not load: set the tracking protocol to http in Mailgun.`,
      );
    }
    scheme = 'http';
    await ctx.logEvent({
      level: 'warn', endpoint: 'mailgun.tracking_https',
      parsed_error: `${name} was on https with certificate status ${cert.status}; set back to http until the certificate is active`,
    });
  }

  if (cert.status === 'processing') notYet(ctx, name, scheme, `Mailgun is still issuing the certificate for ${host}`);
  if (cert.status === 'unknown') notYet(ctx, name, scheme, `Mailgun returned a certificate status this step does not know for ${host} (${cert.raw})`);

  if (cert.status === 'expired') {
    if (!lastCheck(ctx)) await callApi(ctx, `${base}/v2/x509/${host}`, 'mailgun.x509.regenerate', { method: 'PUT', headers, okStatuses: [409] });
    notYet(ctx, name, scheme, lastCheck(ctx) ? `the certificate for ${host} has expired` : `the certificate for ${host} had expired; asked Mailgun to renew it`);
  }

  // No certificate (or a failed one): request it, but only once the tracking
  // CNAME resolves. Right after dns.mailgun_records it is usually still
  // propagating; re-verifying makes Mailgun look again instead of waiting for
  // its own schedule.
  if (!cnameOk) {
    if (!reverified) await reverify();
    if (!cnameOk) notYet(ctx, name, scheme, `Mailgun does not see the tracking CNAME ${host} -> mailgun.org yet (DNS may still be propagating)`);
  }

  if (cert.status === 'error') {
    // A failed issue stays failed until asked again. Ask on the first check of a
    // (re)try and then every 15th, never on the last and not every minute: Let's
    // Encrypt limits failed validations per host per hour. Mailgun does not
    // document what 409 means here, so a 409 is logged and the renew call
    // (PUT) is tried too.
    if (!lastCheck(ctx) && (ctx.attempt === 1 || ctx.attempt % 15 === 0)) {
      const post = await callApi(ctx, `${base}/v2/x509/${host}`, 'mailgun.x509.create', { method: 'POST', headers, okStatuses: [409] });
      if (post.status === 409) {
        const put = await callApi(ctx, `${base}/v2/x509/${host}`, 'mailgun.x509.regenerate', { method: 'PUT', headers, okStatuses: [400, 404, 409] });
        await ctx.logEvent({
          level: 'warn', endpoint: 'mailgun.tracking_https',
          parsed_error: `${host}: the certificate request after a failed issue answered 409; the renew call answered ${put.status}`,
        });
      }
    }
    notYet(ctx, name, scheme, `Mailgun could not issue the certificate for ${host}${cert.error ? ` (${cert.error})` : ''}`);
  }

  // 'none': request it. Mailgun issues it in the background (202), after which
  // the status reads 'processing', so this does not repeat; a 409 (not
  // documented by Mailgun) is accepted and the next check reads the status.
  if (!lastCheck(ctx)) await callApi(ctx, `${base}/v2/x509/${host}`, 'mailgun.x509.create', { method: 'POST', headers, okStatuses: [409] });
  notYet(ctx, name, scheme, lastCheck(ctx) ? `Mailgun has no certificate for ${host}` : `requested a certificate for ${host}`);
}

async function trackingHttpsDry(ctx: StepContext): Promise<Record<string, unknown>> {
  const name = sendingDomain(ctx);
  // The domain may not exist yet in a dry run, so a failed read is reported, not thrown.
  try {
    const dom = await callApi<any>(ctx, `${baseUrl()}/v3/domains/${name}`, 'mailgun.domains.get', { method: 'GET', headers: authHeaders() });
    const host = trackingHost(name, dom.body);
    const scheme = dom.body?.domain?.web_scheme ?? null;
    const cert = await certStatus(ctx, host);
    const cname = trackingCnameValid(host, (dom.body?.sending_dns_records ?? []) as MailgunDnsRecord[]);
    const note =
      cert.status === 'active'
        ? scheme === 'https' ? 'dry-run: already https' : 'dry-run: live would set web_scheme https'
        : cname
          ? `dry-run: live would request (or wait for) the certificate, then set https`
          : 'dry-run: live would wait for the tracking CNAME, then request the certificate';
    return simulated({ domain: name, tracking_host: host, certificate: cert.status, web_scheme: scheme, tracking_cname_valid: cname, note });
  } catch (e) {
    return simulated({ domain: name, note: `dry-run: could not read the domain (${(e as Error).message.slice(0, 120)}); live sets https once its certificate is active` });
  }
}

export const mailgunSteps: Step[] = [
  {
    key: 'mailgun.tracking',
    wave: 1,
    safetyClass: 'reversible-write',
    // Right after the domain exists. Independent of DNS: these are settings on
    // the Mailgun domain, not records.
    dependsOn: ['mailgun.add_domain'],
    maxAttempts: 5,
    retryProfile: 'flaky',
    isApplicable: () => true,
    runReal: trackingReal,
    runDry: trackingDry,
  },
  {
    // Certificate for the tracking host, then web_scheme https. After verify,
    // because Mailgun issues the certificate through the tracking CNAME that
    // dns.mailgun_records writes. Polls once a minute (certificate issue and DNS
    // propagation are someone else's clock). Nothing waits on it: not the
    // roll-up and not phase0.gate, so a slow certificate never holds up Wave 1.
    key: 'mailgun.tracking_https',
    wave: 1,
    safetyClass: 'reversible-write',
    dependsOn: ['mailgun.verify'],
    maxAttempts: HTTPS_POLL_ATTEMPTS,
    retryProfile: 'poll',
    isApplicable: () => true,
    runReal: trackingHttpsReal,
    runDry: trackingHttpsDry,
  },
  {
    key: 'mailgun.add_domain',
    wave: 1,
    safetyClass: 'reversible-write',
    // Mailgun must run BEFORE DNS: creating the domain is what yields the real
    // DKIM key + sending records that dns.mailgun_records then writes.
    dependsOn: ['namecheap.purchase_domain'],
    maxAttempts: 5,
    retryProfile: 'flaky',
    isApplicable: () => true,
    runReal: addDomainReal,
    runDry: addDomainDry,
  },
  {
    key: 'mailgun.verify',
    wave: 1,
    safetyClass: 'reversible-write',
    // After the DNS records are written, ask Mailgun to verify them.
    dependsOn: ['dns.mailgun_records'],
    maxAttempts: 3,
    retryProfile: 'flaky',
    isApplicable: () => true,
    runReal: verifyDomainReal,
    runDry: verifyDomainDry,
  },
];
