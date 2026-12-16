import type { Step, StepContext } from '../../types.js';
import { db } from '../../supabase.js';
import { callApi } from '../../lib/http.js';
import { config } from '../../config.js';
import { profileOf, siblingOutput, simId, simulated, slugifyChannel, chunkText } from './util.js';
import { SCHEMAS } from '../../profile/canonical.js';
import { readReturningAnswers, findPriorRun, zapChannelFrom, type RunSummary } from '../../lib/returning.js';
import { AI_BUILDERS, CUSTOM_CODE } from '../../lib/sitebuild.js';
import { lifecycleSummary } from './hubspot.js';
import { ghlCustomerSummary } from '../../lib/whizhq.js';

/**
 * Slack workers (spec section 11): create the client channel, post the sale
 * summary, and post the human-readable profile + a pinned client-profile.json
 * (non-sensitive only). reversible-write: simulated in dry-run.
 *
 * Slack's Web API returns HTTP 200 with {ok:false,error} on failure, so we check
 * the body and throw to engage the runner's retry/flag path.
 */
const SLACK = 'https://slack.com/api';

function authHeader(): Record<string, string> {
  return { authorization: `Bearer ${config.slack.botToken()}` };
}

export async function slackPost<T = any>(ctx: StepContext, method: string, payload: unknown): Promise<T> {
  const res = await callApi<any>(ctx, `${SLACK}/${method}`, `slack.${method}`, {
    method: 'POST',
    headers: authHeader(),
    json: payload,
  });
  if (!res.body?.ok) throw new Error(`slack.${method}: ${res.body?.error ?? 'unknown error'}`);
  return res.body as T;
}

/** Dry-run auth probe: read-safe auth.test confirms the token works. */
async function authProbe(ctx: StepContext): Promise<void> {
  const res = await callApi<any>(ctx, `${SLACK}/auth.test`, 'slack.auth.test', {
    method: 'POST',
    headers: authHeader(),
  });
  if (!res.body?.ok) throw new Error(`slack.auth.test: ${res.body?.error ?? 'auth failed'}`);
}

async function channelId(ctx: StepContext): Promise<string> {
  const id = ctx.run.slack_channel_id as string | undefined;
  if (!id) throw new Error('slack: channel id not set (create_channel must run first)');
  return id;
}

/** Find an existing public channel by name. Walks pages until found or exhausted.
 *  Returns null on missing_scope (channels:read not granted) so the caller can
 *  fall back to the next strategy without flagging the whole run. */
async function findChannelByName(ctx: StepContext, name: string): Promise<string | null> {
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) { // safety bound; ~20k channels max
    const url =
      `${SLACK}/conversations.list?exclude_archived=true&limit=1000&types=public_channel` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const res = await callApi<any>(ctx, url, 'slack.conversations.list', { method: 'GET', headers: authHeader() });
    if (!res.body?.ok) {
      // missing_scope: log + skip; caller will try the create path next.
      if (res.body?.error === 'missing_scope') {
        await ctx.logEvent({ level: 'warn', endpoint: 'slack.conversations.list', parsed_error: 'channels:read not granted; skipping lookup' });
        return null;
      }
      throw new Error(`slack.conversations.list: ${res.body?.error ?? 'unknown error'}`);
    }
    const hit = (res.body.channels as Array<{ id: string; name: string }>).find((c) => c.name === name);
    if (hit) return hit.id;
    cursor = res.body.response_metadata?.next_cursor || undefined;
    if (!cursor) return null;
  }
  return null;
}

/** Public channels can be joined without an invite; safe to call repeatedly. */
async function joinIfPublic(ctx: StepContext, id: string): Promise<void> {
  await callApi(ctx, `${SLACK}/conversations.join`, 'slack.conversations.join', {
    method: 'POST',
    headers: authHeader(),
    json: { channel: id },
  });
  // Ignore not-ok responses (already in channel, private, etc.); next call will surface real issues.
}

/**
 * Check the bot can actually post to a preset channel, and return its name.
 *
 * A Zapier-made channel is public, so joinIfPublic covers it. A returning
 * client's existing channel is usually PRIVATE (most older client channels
 * are), and a bot cannot join a private channel by itself. Without this check
 * the run would carry on and the roll-up, the WhizHQ posts and the onboarding
 * form delivery would all fail later against a channel nobody can see why they
 * cannot reach. Flagging here puts the fix ("invite the bot") on the step that
 * owns the channel. Only clear "not in it" answers flag; anything ambiguous
 * (missing scope, a Slack hiccup) is logged and let through, as before.
 */
async function confirmPresetChannel(ctx: StepContext, id: string): Promise<string | null> {
  const res = await callApi<any>(ctx, `${SLACK}/conversations.info?channel=${encodeURIComponent(id)}`, 'slack.conversations.info', {
    method: 'GET',
    headers: authHeader(),
  });
  const body = res.body ?? {};
  const invite =
    `Invite the bot to it (in the channel: /invite @WhizHQ, the app that posts these roll-ups) and retry this step.`;
  if (body.ok) {
    const ch = body.channel ?? {};
    if (ch.is_archived) {
      throw new Error(`slack: channel #${ch.name ?? id} is archived. Unarchive it, or set the right channel on the run, then retry this step.`);
    }
    if (ch.is_member === false) throw new Error(`slack: the bot is not a member of #${ch.name ?? id}. ${invite}`);
    return (ch.name as string | undefined) ?? null;
  }
  if (body.error === 'channel_not_found') {
    throw new Error(
      `slack: channel ${id} is not visible to the bot. It is most likely a private channel the bot was never ` +
        `invited to (or the link points at the wrong channel). ${invite}`,
    );
  }
  await ctx.logEvent({ level: 'warn', endpoint: 'slack.conversations.info', parsed_error: `could not confirm channel ${id}: ${body.error ?? 'unknown'}` });
  return null;
}

// --- create_channel (find-or-create) ---
// Order of preference, given some workspaces block bot channel creation:
//   1. The run already has slack_channel_id (e.g. Zapier passed it on the webhook).
//   2. A public channel named client-<slug> already exists; join + use it.
//   3. Try conversations.create; if the workspace allows it, great.
//   4. Flag with a clear "please create #client-<slug> and retry" message.
async function createChannelReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const name = slugifyChannel((ctx.run.client_name as string) || ctx.run.id);

  // 1. Already set (Zapier, a returning client's existing channel, or a previous run).
  if (ctx.run.slack_channel_id) {
    const id = ctx.run.slack_channel_id as string;
    await joinIfPublic(ctx, id);
    const actual = await confirmPresetChannel(ctx, id);
    return { channel_id: id, name: actual ?? name, source: 'preset' };
  }

  // 2. Find an existing channel by name.
  const existing = await findChannelByName(ctx, name);
  if (existing) {
    await joinIfPublic(ctx, existing);
    await db().from('onboarding_runs').update({ slack_channel_id: existing, updated_at: new Date().toISOString() }).eq('id', ctx.run.id);
    return { channel_id: existing, name, source: 'found' };
  }

  // 3. Try to create. Some workspaces restrict this; if so we flag.
  try {
    const res = await slackPost<any>(ctx, 'conversations.create', { name });
    const id = res.channel.id as string;
    await db().from('onboarding_runs').update({ slack_channel_id: id, updated_at: new Date().toISOString() }).eq('id', ctx.run.id);
    return { channel_id: id, name, source: 'created' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `slack: no existing channel named #${name} and bot cannot create one (${msg}). ` +
      `Create #${name} in Slack (or have Zapier do it) and retry this step.`,
    );
  }
}
async function createChannelDry(ctx: StepContext): Promise<Record<string, unknown>> {
  await authProbe(ctx);
  const name = slugifyChannel((ctx.run.client_name as string) || ctx.run.id);
  // Dry-run reports whether the channel would be found vs. created.
  const existing = await findChannelByName(ctx, name);
  return simulated({ channel_id: existing ?? simId('C'), name, source: existing ? 'found' : 'would_create_or_flag' });
}

// --- post_sale_summary ---
function saleSummaryText(ctx: StepContext): string {
  const p = profileOf(ctx.run);
  const lines = [
    `*New client onboarding: ${p.office_name ?? ctx.run.client_name ?? 'Unknown'}*`,
    p.package ? `• Package: ${p.package}` : '',
    p.invoice_amount ? `• Invoice: ${p.invoice_amount}` : '',
    p.contract_length ? `• Contract: ${p.contract_length}` : '',
    p.start_date ? `• Start: ${p.start_date}` : '',
    p.client_specialty ? `• Specialty: ${p.client_specialty}` : '',
    p.special_additions ? `• Promised: ${p.special_additions}` : '',
    p.website_url ? `• Website: ${p.website_url}` : '',
  ].filter(Boolean);
  return lines.join('\n');
}
async function postSaleSummaryReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const res = await slackPost<any>(ctx, 'chat.postMessage', { channel: await channelId(ctx), text: saleSummaryText(ctx), mrkdwn: true });
  return { ts: res.ts };
}
async function postSaleSummaryDry(ctx: StepContext): Promise<Record<string, unknown>> {
  await authProbe(ctx);
  return simulated({ ts: simId('ts'), preview: saleSummaryText(ctx) });
}

// Internal bookkeeping other steps write into client_profile_json (Mailgun's
// DNS record arrays, crawl's detected-platform readouts, the assigned warmup
// inbox) - useful for those steps to read back, but not "what the client
// said," so they don't belong in a summary meant for reviewing client answers.
const INTERNAL_PROFILE_KEYS = new Set([
  'mailgun_sending_dns', 'mailgun_receiving_dns',
  'detected_platform', 'detected_wp_builder', 'detected_wp_theme',
  'detected_themes', 'detected_plugins', 'detected_integrations', 'detected_fonts',
  'detected_hosting', 'detected_framework', 'detected_ai_built', 'detected_ai_signs', 'detected_forms', 'detected_dead_widgets',
  'warmup_inbox', 'wave2_canvas_id',
  'whizhq_client_id', 'whizhq_portal_url', 'whizhq_crawl_id', 'whizhq_crawl_restarted_at_poll',
]);

// --- post profile + pinned JSON ---

// Pretty label for each canonical key, pulled from the single source of truth
// (profile/canonical.ts's CanonicalKey.description) instead of a second,
// hand-maintained label list that would drift out of sync with it.
const KEY_LABELS: Record<string, string> = Object.fromEntries(
  [...SCHEMAS.intake.keys, ...SCHEMAS.clientform.keys].map((k) => [k.key, k.description]),
);
function labelFor(key: string): string {
  return KEY_LABELS[key] ?? key;
}

/**
 * Groups the profile into a scannable, sectioned summary instead of one flat
 * bullet dump in whatever order the merge happened to produce - the actual
 * "wall of text" complaint. Order is most-wanted-first. A key not listed here
 * still shows, bucketed into "Other" at the end, so nothing silently
 * disappears if a new canonical key gets added later without updating this.
 */
const PROFILE_GROUPS: { title: string; emoji: string; keys: string[] }[] = [
  { title: 'Practice', emoji: '🏥', keys: [
    'office_name', 'legal_business_name', 'client_specialty', 'package',
    'contract_length', 'start_date', 'invoice_amount', 'special_additions', 'book_to_mail',
  ] },
  { title: 'Point of contact', emoji: '👤', keys: [
    'doctor_first_name', 'doctor_last_name', 'doctor_email', 'doctor_mobile',
    'office_manager_name', 'office_manager_email', 'point_person', 'contact_phone', 'contact_email',
  ] },
  { title: 'Location', emoji: '📍', keys: [
    'nap_address', 'nap_street', 'nap_city', 'nap_state', 'nap_zip', 'nap_phone', 'nap_email', 'other_locations',
  ] },
  { title: 'Online presence', emoji: '🌐', keys: [
    'website_url', 'website_build_type', 'website_build_notes',
    'youtube_url', 'facebook_url', 'instagram_url', 'linkedin_url',
  ] },
  { title: 'Marketing & positioning', emoji: '🎯', keys: [
    'usp_reason', 'focus_services', 'ideal_patient', 'differentiators', 'credentials', 'providers', 'goals_12mo',
  ] },
  { title: 'Business details', emoji: '📊', keys: [
    'monthly_revenue', 'lifetime_patient_value', 'insurance_vs_cash', 'financing_options',
    'year_founded', 'geo_targets', 'office_hours', 'email_count', 'chamber_of_commerce',
    'licensed_states', 'years_experience',
  ] },
  { title: 'Personal & story', emoji: '💬', keys: [
    'hobbies', 'birthdays', 'undergrad', 'residency', 'medical_school', 'community_groups',
  ] },
  { title: 'Program terms', emoji: '📝', keys: ['agreement_ack', 'referral_interest', 'referral_doctors'] },
  { title: 'Submission', emoji: '🕓', keys: ['submitted_at'] },
];

/** A group's rendered text can occasionally exceed Slack's ~3000-char
 *  per-block limit (a long narrative answer); split into multiple blocks. */
function sectionBlocksFor(header: string, lines: string[]): unknown[] {
  const body = lines.join('\n');
  if (`${header}\n${body}`.length <= 2900) {
    return [{ type: 'section', text: { type: 'mrkdwn', text: `${header}\n${body}` } }];
  }
  const parts = chunkText(body, 2800);
  return parts.map((text, i) => ({
    type: 'section',
    text: { type: 'mrkdwn', text: i === 0 ? `${header}\n${text}` : `_${header.replace(/\*/g, '')} (cont'd)_\n${text}` },
  }));
}

/** Group + render the profile into Block Kit sections, mirroring the Wave 1
 *  roll-up's visual style, instead of one flat, hard-to-scan bullet list. */
function groupedProfileBlocks(p: Record<string, string>): unknown[] {
  const used = new Set<string>();
  const blocks: unknown[] = [];

  for (const group of PROFILE_GROUPS) {
    const lines = group.keys
      .filter((k) => p[k] != null)
      .map((k) => { used.add(k); return `• *${labelFor(k)}:* ${p[k]}`; });
    if (lines.length === 0) continue;
    blocks.push(...sectionBlocksFor(`${group.emoji} *${group.title}*`, lines));
  }

  const leftoverKeys = Object.keys(p).filter((k) => !used.has(k));
  if (leftoverKeys.length > 0) {
    const lines = leftoverKeys.map((k) => `• *${labelFor(k)}:* ${p[k]}`);
    blocks.push(...sectionBlocksFor('🗂️ *Other*', lines));
  }

  return blocks;
}

/** JSON code block, also split defensively for very large profiles. */
function jsonBlocks(json: string): unknown[] {
  if (json.length <= 2800) {
    return [{ type: 'section', text: { type: 'mrkdwn', text: `\`\`\`client-profile.json\n${json}\n\`\`\`` } }];
  }
  const parts = chunkText(json, 2700);
  return parts.map((part, i) => ({
    type: 'section',
    text: { type: 'mrkdwn', text: `\`\`\`client-profile.json${parts.length > 1 ? ` (part ${i + 1}/${parts.length})` : ''}\n${part}\n\`\`\`` },
  }));
}

function profileMessage(ctx: StepContext): { blocks: unknown[]; fallback: string; json: string } {
  const p = profileOf(ctx.run);
  const clientAnswers = Object.fromEntries(Object.entries(p).filter(([k]) => !INTERNAL_PROFILE_KEYS.has(k)));
  const json = JSON.stringify(clientAnswers, null, 2); // non-sensitive, client-answer fields only
  const client = (ctx.run.client_name as string | undefined) ?? clientAnswers.office_name ?? 'client';

  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: `📋 Client profile — ${client}`, emoji: true } },
    ...groupedProfileBlocks(clientAnswers),
    { type: 'divider' },
    ...jsonBlocks(json),
  ];
  return { blocks, fallback: `Client profile — ${client}`, json };
}
async function postProfileReal(ctx: StepContext): Promise<Record<string, unknown>> {
  const ch = await channelId(ctx);
  const { blocks, fallback, json } = profileMessage(ctx);
  const res = await slackPost<any>(ctx, 'chat.postMessage', { channel: ch, text: fallback, blocks, mrkdwn: true });
  // Pin the profile message so it's the canonical machine-readable record in-channel.
  try {
    await slackPost(ctx, 'pins.add', { channel: ch, timestamp: res.ts });
  } catch (err) {
    await ctx.logEvent({ level: 'warn', endpoint: 'slack.pins.add', parsed_error: err instanceof Error ? err.message : String(err) });
  }
  return { ts: res.ts, profile_bytes: json.length };
}
async function postProfileDry(ctx: StepContext): Promise<Record<string, unknown>> {
  await authProbe(ctx);
  const { json } = profileMessage(ctx);
  return simulated({ ts: simId('ts'), profile_bytes: json.length });
}

// --- post_clientform_profile: deliver the Client MMW onboarding form ---------
// (2026-08-19) This post is the END of the pipeline. The onboarding form used to
// be the trigger for a Wave 2 research chain (keyword pulls, AI drafts, Advice
// Local listings); the team decided the engine should stop once the form has
// landed in the client's Slack channel, so this step now stands alone.
//
// Two things it deliberately refuses to fail on, because "the form never showed
// up in Slack" is the only outcome that actually costs the team anything:
//   - Normalization is a SOFT dependency. A zap that forwards Google's raw
//     question-id-keyed payload maps zero fields and flags
//     profile.normalize_clientform; the answers still get posted verbatim so a
//     human can read them (and can see the zap needs fixing).
//   - A run with no Slack channel (the submission didn't match a Wave 1 run)
//     falls back to SLACK_FALLBACK_CHANNEL_ID with a "couldn't match" banner
//     instead of dropping the submission on the floor.

/** Google Forms / Zapier envelope fields - metadata, never client answers. */
const FORM_META_KEYS = new Set([
  'id', 'create_time', 'createtime', 'response_id', 'responseid',
  'last_submitted_time', 'lastsubmittedtime', 'form_id', 'formid',
  'zap_meta_human_now', 'zap_meta_utc_iso', 'zap_search_was_found_status',
]);
function isFormMetaKey(label: string): boolean {
  return FORM_META_KEYS.has(label.trim().toLowerCase().replace(/\s+/g, '_'));
}

/** Render one raw form answer as a bullet, or null if there's nothing to show. */
function rawAnswerLine(label: string, value: unknown): string | null {
  if (isFormMetaKey(label)) return null;
  const text = Array.isArray(value)
    ? value.map((v) => String(v)).join(', ')
    : value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const trimmed = text.trim();
  if (!trimmed) return null;
  const capped = trimmed.length > 600 ? `${trimmed.slice(0, 600)}…` : trimmed;
  return `• *${label.trim()}:* ${capped}`;
}

export interface ClientFormPost {
  blocks: unknown[];
  fallback: string;
  /** canonical fields the normalizer recognized (0 => the zap is misconfigured) */
  mappedCount: number;
  /** raw answers posted verbatim underneath (unmapped, or everything on failure) */
  rawCount: number;
}

/**
 * Build the onboarding-form post. Pure (no I/O) so it can be unit-tested.
 *
 * `normalizeOutput` is profile.normalize_clientform's output_json when that step
 * succeeded, or null when it failed / hasn't run - in which case the whole raw
 * submission is posted as-is rather than nothing.
 */
export function buildClientFormPost(
  run: Record<string, any>,
  normalizeOutput: Record<string, any> | null,
  opts: { unmatched?: boolean } = {},
): ClientFormPost {
  const raw = (run.raw_clientform_json ?? {}) as Record<string, unknown>;
  const profile = profileOf(run as any);
  const client =
    (run.client_name as string | undefined) ?? profile.office_name ?? profile.legal_business_name ?? 'client';

  const mappedKeys: string[] = Array.isArray(normalizeOutput?.mapped_keys) ? normalizeOutput!.mapped_keys : [];
  const mapped: Record<string, string> = {};
  for (const k of mappedKeys) {
    if (INTERNAL_PROFILE_KEYS.has(k) || profile[k] == null) continue;
    mapped[k] = profile[k];
  }

  // Answers the normalizer couldn't place (or every answer, when it never ran):
  // posted verbatim so nothing the client typed goes missing from the channel.
  const unmappedEntries: { raw_label?: string; raw_value?: unknown }[] = Array.isArray(normalizeOutput?.unmapped)
    ? normalizeOutput!.unmapped
    : [];
  const rawLines = normalizeOutput
    ? unmappedEntries.map((u) => rawAnswerLine(String(u.raw_label ?? ''), u.raw_value)).filter((l): l is string => !!l)
    : Object.entries(raw).map(([k, v]) => rawAnswerLine(k, v)).filter((l): l is string => !!l);

  const mappedCount = Object.keys(mapped).length;
  const notes: string[] = [];
  if (opts.unmatched) {
    notes.push(
      `⚠️ *Couldn't match this submission to a client channel* — posting here instead. ` +
        `Check the website answer against the run's domain, then move/repost as needed.`,
    );
  }
  if (mappedCount === 0) {
    notes.push(
      `⚠️ *The field labels didn't come through as question text*, so nothing could be filed into the ` +
        `client profile — the answers below are exactly as the webhook received them. Fix the zap ` +
        `(trigger on the linked responses Sheet, send the whole row) so future submissions map cleanly.`,
    );
  }

  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: `📝 Onboarding form — ${client}`, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: `The Client MMW onboarding form just came in. Here's everything they submitted.` } },
  ];
  for (const note of notes) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: note } });
  blocks.push({ type: 'divider' });

  if (mappedCount > 0) blocks.push(...groupedProfileBlocks(mapped));
  if (rawLines.length > 0) {
    if (mappedCount > 0) blocks.push({ type: 'divider' });
    blocks.push(...sectionBlocksFor(mappedCount > 0 ? '🗂️ *Other answers*' : '📄 *Answers as submitted*', rawLines));
  }
  if (mappedCount === 0 && rawLines.length === 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_The submission arrived empty — nothing to show._' } });
  }
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `OnboardEngine · run \`${run.id}\`` }] });

  return {
    blocks,
    fallback: `Onboarding form — ${client}`,
    mappedCount,
    rawCount: rawLines.length,
  };
}

/** The client's own channel, or the fallback channel when the run has none. */
function clientFormChannel(ctx: StepContext): { channel: string; unmatched: boolean } {
  const own = ctx.run.slack_channel_id as string | undefined;
  if (own) return { channel: own, unmatched: false };
  // No client channel: the fallback channel if one is set, else a DM to the
  // person who handles "this needs a human" (a Slack user id works as a
  // chat.postMessage channel; it lands in their DM with the bot).
  const fallback = config.slack.fallbackChannelId() || config.slack.alertUserId();
  if (!fallback) {
    throw new Error(
      'slack: this run has no channel and neither SLACK_FALLBACK_CHANNEL_ID nor SLACK_ALERT_USER_ID is set, ' +
        'so the onboarding form has nowhere to go. Set one (or link this run to a Wave 1 run) and retry.',
    );
  }
  return { channel: fallback, unmatched: true };
}

async function postClientFormReal(ctx: StepContext): Promise<Record<string, unknown>> {
  let { channel, unmatched } = clientFormChannel(ctx);
  const normalize = await siblingOutput(ctx.run.id, 'profile.normalize_clientform');
  const post = buildClientFormPost(ctx.run as unknown as Record<string, any>, normalize?.output ?? null, { unmatched });
  const message = { text: post.fallback, blocks: post.blocks, mrkdwn: true };

  let res: any;
  try {
    res = await slackPost<any>(ctx, 'chat.postMessage', { channel, ...message });
  } catch (err) {
    // The fallback channel id was wrong (or the bot was never invited) from
    // 2026-09-11 to 2026-11-06, and nine unmatched forms died here with
    // channel_not_found. An unmatched form must reach a person, so when the
    // fallback channel can't be posted to, DM the alert user instead.
    const dm = config.slack.alertUserId();
    const msg = err instanceof Error ? err.message : String(err);
    if (!unmatched || !dm || dm === channel || !/channel_not_found|not_in_channel|is_archived/.test(msg)) throw err;
    await ctx.logEvent({
      level: 'warn',
      endpoint: 'slack.post_clientform_profile',
      parsed_error: `fallback channel ${channel} refused the post (${msg}); sent as a DM to ${dm} instead`,
    });
    channel = dm;
    res = await slackPost<any>(ctx, 'chat.postMessage', { channel, ...message });
  }
  // Pin it in the client's own channel (it's the record of what they told us).
  // Never in the fallback channel - that one is shared and would fill up.
  if (!unmatched) {
    try {
      await slackPost(ctx, 'pins.add', { channel, timestamp: res.ts });
    } catch (err) {
      await ctx.logEvent({ level: 'warn', endpoint: 'slack.pins.add', parsed_error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (post.mappedCount === 0) {
    await ctx.logEvent({
      level: 'warn',
      endpoint: 'slack.post_clientform_profile',
      parsed_error: `posted the form with 0 normalized fields (${post.rawCount} raw answers) - check the clientform zap's field mapping`,
    });
  }
  return { posted: true, ts: res.ts, channel, unmatched, mapped_fields: post.mappedCount, raw_answers: post.rawCount };
}

async function postClientFormDry(ctx: StepContext): Promise<Record<string, unknown>> {
  await authProbe(ctx);
  const { channel, unmatched } = clientFormChannel(ctx);
  const normalize = await siblingOutput(ctx.run.id, 'profile.normalize_clientform');
  const post = buildClientFormPost(ctx.run as unknown as Record<string, any>, normalize?.output ?? null, { unmatched });
  return simulated({ ts: simId('ts'), channel, unmatched, mapped_fields: post.mappedCount, raw_answers: post.rawCount });
}

// --- wave1.rollup: one post listing the created assets + their links ---------
// Replaces the redundant sale-summary / profile reposts (the Zap already posts
// the form fields). This is the team's "everything's set up" catch: each asset
// with a link, the detected website platform, and a flag on anything to review.
const W1_ASSET_STEPS = [
  'slack.create_channel',
  'whizhq.create_client',
  'hubspot.upsert',
  'whizhq.ghl_customer',
  'clickup.clone_template',
  'clickup.onboarding_list',
  'clickup.master_tracker',
  'clickup.client_work',
  'whizhq.clickup_folder',
  'drive.create_folders',
  'ghl.provision_subaccount',
  'namecheap.purchase_domain',
  'dns.ghl_records',
  'dns.mailgun_records',
  'mailgun.add_domain',
  'mailgun.tracking',
  'mailgun.verify',
  // Read for the tracking line only: the roll-up never waits on it.
  'mailgun.tracking_https',
  'warmup.enroll',
  'crawl.detect_platform',
];

function rollupEmoji(s: string | undefined): string {
  return s === 'succeeded' ? '✅' : s === 'simulated' ? '🔵' : s === 'skipped' ? '⏭️' : (s === 'flagged' || s === 'failed') ? '⚠️' : '⏳';
}

/** Slack hyperlink: renders as a clickable label instead of a raw URL. */
function link(url: string, label: string): string {
  return `<${url}|${label}>`;
}

/** Join a list for display, capping length so the roll-up stays tidy. */
function capList(items: unknown, max: number): string {
  const arr = (Array.isArray(items) ? items : []).map((x) => String(x)).filter(Boolean);
  if (arr.length === 0) return '';
  const shown = arr.slice(0, max).join(', ');
  return arr.length > max ? `${shown} (+${arr.length - max} more)` : shown;
}

/**
 * The homepage's forms: what each is for, where it submits, whether it sits in
 * a pop-up, and widgets that look like forms but cannot submit. Empty for runs
 * from before the crawl read forms (no detected_forms key), so an old roll-up
 * claims nothing.
 *
 * Leads from a form that posts to the host (Netlify Forms), a form service, a
 * mailto link or a page script go to whoever set that up, not to MMW or GHL,
 * so the team gets an action to find out where they land before launch.
 */
export function formLines(profile: Record<string, any>): string[] {
  if (!Array.isArray(profile.detected_forms)) return [];
  const forms = profile.detected_forms as { purpose: string; label: string | null; handler: string; inPopup?: boolean; embedded?: boolean }[];
  const widgets = Array.isArray(profile.detected_dead_widgets) ? (profile.detected_dead_widgets as string[]) : [];
  const lines: string[] = [];
  if (!forms.length) {
    lines.push(`     • Forms: none found on the home page${widgets.length ? '' : ' (check the contact page by hand)'}`);
  } else {
    const desc = forms.slice(0, 5).map((f) => {
      const where = [f.inPopup ? 'pop-up' : '', f.embedded ? 'embedded' : ''].filter(Boolean).join(', ');
      return `${f.purpose}${where ? ` (${where})` : ''} via ${f.handler}`;
    });
    lines.push(`     • Forms on the home page: ${desc.join('; ')}${forms.length > 5 ? ` (+${forms.length - 5} more)` : ''}`);
  }
  for (const w of widgets.slice(0, 2)) lines.push(`     • ⚠️ Not a working form: ${w}`);
  const offPlatform = [...new Set(forms.map((f) => f.handler).filter((h) => /^(Netlify Forms|Formspree|form service|mailto|page script|posts to)/.test(h)))];
  if (offPlatform.length) {
    const netlify = offPlatform.includes('Netlify Forms') ? ' (Netlify Forms emails whoever owns the Netlify account)' : '';
    lines.push(
      `        ↳ *Action:* find out who receives these form submissions today${netlify}, so no leads are lost when forms move to GHL.`,
    );
  }
  return lines;
}

/**
 * Build the "Website" block: a platform/builder headline (with MMW's
 * take-in-house vs refer-out call) plus the tech fingerprint the crawl pulled
 * from the homepage (theme(s), plugins & tools, integrations, fonts).
 */
function websiteSection(profile: Record<string, any>): string {
  const platform = (profile.detected_platform as string | undefined) || 'unknown';
  const builder = profile.detected_wp_builder as string | undefined;

  const hosting = profile.detected_hosting as string | undefined;
  const framework = profile.detected_framework as string | undefined;
  const aiBuilt = profile.detected_ai_built as 'likely' | 'possible' | undefined;
  const hostedOn = hosting ? ` (hosted on ${hosting}${framework ? `, ${framework}` : ''})` : framework ? ` (${framework})` : '';

  let head: string;
  if (platform === 'unknown') {
    head = `⚠️  *Website:* platform unknown — confirm manually`;
  } else if (platform === CUSTOM_CODE) {
    const ai = aiBuilt === 'likely' ? ', likely AI-generated' : aiBuilt === 'possible' ? ', possibly AI-generated' : '';
    head = `⚠️  *Website:* custom code, no CMS${ai}${hostedOn}. Nothing to log into or take over, so plan it as a rebuild.`;
  } else if (AI_BUILDERS.has(platform)) {
    head = `⚠️  *Website:* built with ${platform}, an AI site builder${hostedOn}. Plan it as a rebuild.`;
  } else if (platform === 'WordPress') {
    const ready = profile.mmw_take_in_house === true;
    head = `${ready ? '✅' : '⚠️'}  *Website:* WordPress${builder ? ` / ${builder}` : ''} ${ready ? '— Elementor, take in-house' : '— not Elementor, review'}`;
  } else {
    head = `⚠️  *Website:* ${platform} — proprietary, refer-out / rebuild`;
  }

  // Merge plugin-path detections with third-party integration matches, deduped.
  const tools: string[] = [];
  const seen = new Set<string>();
  for (const t of [...(profile.detected_plugins ?? []), ...(profile.detected_integrations ?? [])]) {
    const key = String(t).toLowerCase();
    if (!seen.has(key)) { seen.add(key); tools.push(String(t)); }
  }

  const detail: string[] = [];
  const signs = Array.isArray(profile.detected_ai_signs) ? (profile.detected_ai_signs as string[]) : [];
  if (signs.length) {
    detail.push(`     • Why it looks AI-generated:`);
    for (const s of signs.slice(0, 5)) detail.push(`          ◦ ${s}`);
  }
  if (hosting && platform !== CUSTOM_CODE && !AI_BUILDERS.has(platform)) detail.push(`     • Hosting: ${hosting}`);
  detail.push(...formLines(profile));
  const themes = capList(profile.detected_themes, 3);
  if (themes) detail.push(`     • Theme: ${themes}`);
  const toolsLine = capList(tools, 12);
  if (toolsLine) detail.push(`     • Plugins & tools: ${toolsLine}`);
  const fonts = capList(profile.detected_fonts, 8);
  if (fonts) detail.push(`     • Fonts: ${fonts}`);

  return detail.length ? `${head}\n${detail.join('\n')}` : head;
}

/** Load the run row + Wave 1 step rows for the roll-up. */
async function loadRollupData(runId: string): Promise<{ r: Record<string, any>; byKey: Map<string, any>; prior: RunSummary | null }> {
  const { data: run } = await db().from('onboarding_runs').select('*').eq('id', runId).single();
  const { data: stepRows } = await db()
    .from('run_steps').select('step_key, status, output_json, last_error').eq('run_id', runId).in('step_key', W1_ASSET_STEPS);
  const byKey = new Map((stepRows ?? []).map((s) => [s.step_key as string, s]));
  const r = (run ?? { id: runId }) as Record<string, any>;
  return { r, byKey, prior: await priorRunFor(r) };
}

/**
 * An earlier LIVE onboarding of the same practice, for the returning-client
 * warning. Never fails the roll-up: a lookup error just means no warning from
 * this signal (the form answer still raises one on its own).
 */
async function priorRunFor(r: Record<string, any>): Promise<RunSummary | null> {
  if (!r.created_at) return null;
  try {
    const { data } = await db()
      .from('onboarding_runs')
      .select('id, client_name, created_at, website_url:client_profile_json->>website_url')
      .eq('recipe', 'full_onboarding')
      .eq('mode', 'live')
      .lt('created_at', r.created_at)
      .order('created_at', { ascending: false })
      .limit(500);
    const profile = (r.client_profile_json ?? {}) as Record<string, any>;
    const current: RunSummary = {
      id: r.id,
      client_name: r.client_name ?? null,
      created_at: r.created_at,
      website_url: typeof profile.website_url === 'string' ? profile.website_url : null,
    };
    return findPriorRun(current, (data ?? []) as unknown as RunSummary[]);
  } catch {
    return null;
  }
}

/**
 * The returning-client block at the top of the roll-up: why the run looks like
 * a returning client, what it reused, and anything that may now be duplicated.
 * Empty for an ordinary new client, so their roll-up is unchanged.
 *
 * Signals, deliberately not including HubSpot's "company already existed":
 * sales creates the company before the deal closes, so it was true on 11 of the
 * last 15 live runs (Oct 2026), nearly all genuinely new clients. A warning on
 * most roll-ups is a warning nobody reads.
 */
export function returningClientLines(
  r: Record<string, any>,
  byKey: Map<string, any>,
  prior: RunSummary | null,
  asLinks: boolean,
): string[] {
  const profile = (r.client_profile_json ?? {}) as Record<string, any>;
  const ans = readReturningAnswers(profile, zapChannelFrom(r.raw_intake_json));
  if (!ans.saidExisting && !ans.slackChannelId && !ans.driveFolderId && !prior) return [];

  const out = (k: string) => (byKey.get(k)?.output_json ?? {}) as Record<string, any>;
  const channelRef = (id: string) => (asLinks ? `<#${id}>` : id);
  const lines: string[] = [ans.saidExisting ? `⚠️  *Returning client*` : `⚠️  *Possible returning client*`];

  if (ans.saidExisting) lines.push(`     • The intake form says this is an existing MMW client.`);
  if (prior) {
    const when = String(prior.created_at).slice(0, 10);
    lines.push(`     • The engine onboarded this practice before: *${prior.client_name ?? 'unnamed'}* on ${when} (run \`${prior.id}\`).`);
    if (!ans.saidExisting) {
      lines.push(`     • The intake form did NOT mark it as existing, so this run may have duplicated the Slack channel, Drive folder and ClickUp folder. Check before work starts.`);
    }
  }

  // Slack
  if (ans.slackChannelId && r.slack_channel_id === ans.slackChannelId) {
    lines.push(`     • ✅ Reused the existing Slack channel${asLinks ? ' (this one)' : ''}.`);
  } else if (ans.slackAnswer && !ans.slackChannelId) {
    lines.push(`     • ⚠️ Couldn't read the Slack channel answer "${ans.slackAnswer}" (paste the channel's link, not its name), so a different channel was used. Keep one and archive the other.`);
  } else if (ans.saidExisting && !ans.slackAnswer) {
    lines.push(`     • ⚠️ No existing Slack channel link was given, so this run used a new channel. If the client already has one, keep one and archive the other.`);
  }
  if (typeof profile.zap_created_channel_id === 'string') {
    lines.push(`     • ⚠️ Zapier also created a new channel (${channelRef(profile.zap_created_channel_id)}). This run used the existing one, so archive the new one.`);
  }

  // Drive
  const drive = out('drive.create_folders');
  if (ans.driveFolderId && drive.reused && r.drive_root_folder_id === ans.driveFolderId) {
    lines.push(`     • ✅ Reused the existing Google Drive folder${drive.folder_name ? ` "${drive.folder_name}"` : ''}.`);
  } else if (ans.driveAnswer && !ans.driveFolderId) {
    lines.push(`     • ⚠️ Couldn't read the Drive folder answer "${ans.driveAnswer}" (paste the folder's link), so a new folder was created. Merge it into the old one.`);
  } else if (ans.saidExisting && !ans.driveAnswer) {
    lines.push(`     • ⚠️ No existing Drive folder link was given, so a new folder was created from the template. If the client already has one, merge them.`);
  }

  if (ans.saidExisting || prior) {
    lines.push(`     • ClickUp: a new client folder and master record were created for this program. Link them to the client's older ClickUp records.`);
    if (out('whizhq.create_client').created === true) {
      lines.push(`     • WhizHQ: a new client record was created. If this practice already had one, make sure work doesn't land on both.`);
    }
  }
  return lines;
}

export interface Wave1Content {
  client: string;
  /** The WhizHQ client dashboard line, or '' when there is no link to show. */
  dashboardLine: string;
  assetLines: string[];
  platformLine: string;
  stackLines: string[];
  allStackSimulated: boolean;
  /** The returning-client block (returningClientLines), empty for a new client. */
  returningLines: string[];
}

/**
 * Suffix for the "DNS (Mailgun records)" stack line: the DMARC record that
 * dns.mailgun_records published or found. Empty for runs from before the step
 * wrote DMARC (their output has no `dmarc`), so an old roll-up claims nothing.
 */
function dmarcNote(dmarc: unknown): string {
  if (!dmarc || typeof dmarc !== 'object') return '';
  const { action, policy, warning } = dmarc as Record<string, unknown>;
  const p = typeof policy === 'string' && policy ? `\`p=${policy}\`` : '';
  const warn = typeof warning === 'string' && warning ? ` ⚠️ ${warning}` : '';
  if (action === 'kept_existing') return ` + DMARC (existing record kept${p ? `, ${p}` : ''})${warn}`;
  return ` + DMARC${p ? ` ${p}` : ''}${warn}`;
}

/**
 * Suffix for the same line about the MX records on mg.<domain> (2026-11-11).
 * `mx` is dns.mailgun_records' own report (were the rows written, or blocked
 * by forwarders); `verify` is mailgun.verify's output, which says whether
 * Mailgun can see them. Empty for runs from before either existed.
 */
function mxNote(mx: unknown, verify: Record<string, any> | null): string {
  const m = (mx && typeof mx === 'object' ? mx : {}) as Record<string, unknown>;
  if (m.action === 'blocked') return ` ⚠️ ${typeof m.warning === 'string' ? m.warning : 'MX records NOT written'}`;
  const wrote = m.action === 'switched_to_mx' || m.action === 'already_mx' ? ' + MX' : '';
  if (!verify || verify.mx_valid === undefined || verify.mx_valid === true) return wrote;
  // Not valid. Right after the write that is normal (propagation); once the
  // domain is verified it means the MX rows really are missing.
  if (!verify.verified) return `${wrote} (MX not confirmed by Mailgun yet)`;
  return `${wrote} ⚠️ ${verify.mx_warning ?? 'Mailgun does not see valid MX records on the sending domain'}`;
}

/**
 * Suffix for the same line about the DKIM keys Mailgun signs with
 * (2026-12-07). Said only once Mailgun has verified the domain: before that the
 * keys are still propagating, and the verification line says so. Empty for runs
 * from before mailgun.verify checked DKIM.
 */
function dkimNote(verify: Record<string, any> | null): string {
  if (!verify || !verify.verified || verify.dkim_valid !== false) return '';
  return ` ⚠️ ${verify.dkim_warning ?? 'Mailgun does not see valid DKIM records on the sending domain'}`;
}

/**
 * Build the roll-up content. `asLinks` controls link rendering: true uses Slack's
 * <url|label> syntax for an API-posted message; false emits raw URLs for a
 * copy-paste message (typed Slack text auto-links raw URLs but does NOT render
 * <url|label>). *bold*, `code`, and emoji render the same either way.
 */
export function buildWave1Content(
  r: Record<string, any>,
  byKey: Map<string, any>,
  asLinks: boolean,
  prior: RunSummary | null = null,
): Wave1Content {
  const stat = (k: string) => (byKey.get(k)?.status as string | undefined);
  const out = (k: string) => (byKey.get(k)?.output_json ?? {}) as Record<string, any>;
  const err = (k: string) => (byKey.get(k)?.last_error as string | undefined);
  const val = (url: string, label: string) => (asLinks ? link(url, label) : url);

  const team = config.clickup.teamId();
  const profile = (r.client_profile_json ?? {}) as Record<string, any>;
  const client = r.client_name ?? 'client';

  // The client dashboard (the WhizHQ client portal): one durable token URL that
  // aggregates every client-facing surface. Its own line near the top, because
  // it is the link the team actually opens. Always the copy STORED when the
  // client was created - never rebuilt from a token, so it survives a re-run.
  // It is client-facing: these channels are internal so posting it is fine, but
  // anyone with the URL sees that client's portal.
  const portalUrl = typeof profile.whizhq_portal_url === 'string' ? profile.whizhq_portal_url : '';
  const whizStatus = stat('whizhq.create_client');
  let dashboardLine = '';
  if (portalUrl) {
    dashboardLine = `${rollupEmoji(whizStatus)}  *Client dashboard:*  ${val(portalUrl, `${client} dashboard`)}`;
  } else if (whizStatus === 'simulated') {
    dashboardLine = `${rollupEmoji(whizStatus)}  *Client dashboard:*  no client created in this dry run`;
  } else if (whizStatus && whizStatus !== 'skipped') {
    // Skipped means WhizHQ isn't configured yet - stay silent then, rather than
    // putting a line about a system nobody has turned on into every roll-up.
    const why = err('whizhq.create_client');
    dashboardLine = `${rollupEmoji(whizStatus)}  *Client dashboard:*  not created in WhizHQ${why ? ` — ${why}` : ''}`;
  }

  const assetLines: string[] = [];
  const returning = readReturningAnswers(profile, zapChannelFrom(r.raw_intake_json));
  const reusedChannel = !!returning.slackChannelId && r.slack_channel_id === returning.slackChannelId;
  assetLines.push(
    `${rollupEmoji(stat('slack.create_channel'))}  *Slack channel*  —  ` +
      (reusedChannel ? (asLinks ? 'this channel (existing, reused)' : 'existing channel, reused') : asLinks ? 'this channel' : 'created'),
  );

  const companyId = (r.hubspot_company_id as string | undefined) ?? out('hubspot.upsert').company_id;
  if (companyId) {
    const portal = config.hubspot.portalId();
    const v = portal ? val(`https://app.hubspot.com/contacts/${portal}/company/${companyId}`, 'Open in HubSpot') : `id ${companyId}`;
    // Lifecycle stage: WhizHQ's Onboarding Manager closes step 0.5 from it.
    const stage = lifecycleSummary(out('hubspot.upsert').lifecycle);
    assetLines.push(`${rollupEmoji(stat('hubspot.upsert'))}  *HubSpot company*  —  ${v}${stage ? ` · ${stage}` : ''}`);
  }

  // Onboarding step 0.8, in MMW's own ClinicWhiz. Anything that did not work is
  // an action for sales, in the same words the checklist uses.
  const ghlContact = out('whizhq.ghl_customer');
  const ghlFailed = ['flagged', 'failed'].includes(stat('whizhq.ghl_customer') ?? '');
  const ghlProblems = (ghlContact.problems as string[] | undefined) ?? (ghlFailed ? [err('whizhq.ghl_customer') || 'the step failed'] : []);
  const ghlWhy = ghlProblems.map((p) => p.replace(/^whizhq\.ghl_customer:\s*/, '').replace(/\s*Safe to retry\.?$/, '').replace(/[.\s]+$/, '')).join('; ');
  const ghlDone = ghlCustomerSummary(ghlContact);
  if (ghlDone || ghlProblems.length) {
    const url = ghlContact.contact_url as string | undefined;
    const what = [url ? val(url, 'Open contact') : '', ghlDone].filter(Boolean).join(' · ');
    assetLines.push(`${ghlProblems.length ? '⚠️' : rollupEmoji(stat('whizhq.ghl_customer'))}  *ClinicWhiz contact*  -  ${what || 'not updated'}`);
    if (ghlProblems.length) assetLines.push(`        ↳ *Action:* finish checklist step 0.8 (Update Contact in GHL) by hand: ${ghlWhy}.`);
    if (ghlContact.returning_client) {
      assetLines.push('        ↳ *Action:* returning client, so not put in the New Client OnBoarding workflow (welcome emails and gift). Add them in ClinicWhiz if they should get it.');
    }
    if (ghlContact.email_opted_out === true) {
      assetLines.push('        ↳ *Note:* this contact has opted out of email in ClinicWhiz, so the welcome emails ' + (ghlContact.returning_client ? 'would' : 'will') + ' not reach them.');
    }
    if (ghlContact.created) {
      assetLines.push('        ↳ *Action:* sales had no contact under this email. If there is an older one under another email, merge them in ClinicWhiz' + (ghlContact.returning_client
        ? '.'
        : ' before moving the deal to Closed WON, keeping this new one as the Master record. Otherwise the welcome emails and gift can go out twice.'));
    }
  }

  const folderId = r.clickup_folder_id as string | undefined;
  if (folderId && team) assetLines.push(`${rollupEmoji(stat('clickup.clone_template'))}  *ClickUp folder*  —  ${val(`https://app.clickup.com/${team}/v/f/${folderId}`, 'Open folder')}`);
  const onboardingListId = out('clickup.onboarding_list').list_id as string | undefined;
  if (onboardingListId && team && stat('clickup.onboarding_list') !== 'skipped') {
    assetLines.push(`${rollupEmoji(stat('clickup.onboarding_list'))}  *ClickUp onboarding checklist*  —  ${val(`https://app.clickup.com/${team}/v/li/${onboardingListId}`, 'Open list')}`);
  }
  const taskId = out('clickup.master_tracker').task_id as string | undefined;
  if (taskId) assetLines.push(`${rollupEmoji(stat('clickup.master_tracker'))}  *ClickUp tracker*  —  ${val(`https://app.clickup.com/t/${taskId}`, 'Open task')}`);
  const work = out('clickup.client_work');
  if (work.list_id && team && stat('clickup.client_work') !== 'skipped') {
    const n = Number(work.deliverables_added ?? 0) + Number(work.deliverables_already_there ?? 0);
    assetLines.push(`${rollupEmoji(stat('clickup.client_work'))}  *ClickUp Client Work*  -  ${val(`https://app.clickup.com/${team}/v/li/${work.list_id}`, 'Open list')} · ${n} program deliverable${n === 1 ? '' : 's'} dated for the year`);
  }
  const panel = out('whizhq.clickup_folder');
  if (panel.wired && panel.view_id && folderId && team) {
    assetLines.push(`${rollupEmoji(stat('whizhq.clickup_folder'))}  *Client Panel*  -  added to the ClickUp folder (${val(`https://app.clickup.com/${team}/v/f/${folderId}`, 'open the folder')}, Client Panel tab): health, deliverables, website status and links from WhizHQ`);
  } else if (panel.clickup_error) {
    assetLines.push(`:warning:  *Client Panel*  -  folder linked in WhizHQ, but the ClickUp view was not added: ${panel.clickup_error}`);
  }

  const driveId = r.drive_root_folder_id as string | undefined;
  if (driveId) {
    const reusedDrive = out('drive.create_folders').reused === true;
    assetLines.push(
      `${rollupEmoji(stat('drive.create_folders'))}  *Google Drive*  —  ` +
        `${val(`https://drive.google.com/drive/folders/${driveId}`, reusedDrive ? 'Open existing Drive folder' : 'Open Drive folder')}` +
        `${reusedDrive ? ' (reused)' : ''}`,
    );
  }

  const locId = r.ghl_location_id as string | undefined;
  if (locId) {
    assetLines.push(`${rollupEmoji(stat('ghl.provision_subaccount'))}  *GHL sub-account*  —  ${val(`https://app.medicalmarketingwhiz.com/v2/location/${locId}/dashboard`, 'Open in GHL')}`);
    // GHL's HIPAA switch is per sub-account only: POST /locations/ has no field
    // for it, there is no agency-wide default, and a snapshot does not carry it.
    // So it stays a manual click, and every engine-made sub-account up to
    // 2026-11-18 was left with it off. The link opens the agency-side Manage
    // Client page, where the switch lives.
    assetLines.push(`        ↳ *Action:* turn on *HIPAA* for this sub-account: ${val(`https://app.medicalmarketingwhiz.com/accounts/detail/${locId}`, 'Manage Client')} > *Advanced Settings* > Advanced Email Settings > HIPAA. GHL can't do this automatically, and it can't be turned off once it's on.`);
    // 10DLC is not automated (the snapshot import covers most of the setup, the
    // submission itself is manual) and approval takes days, so it has to be
    // started now rather than when the first campaign is ready to send. Every
    // program uses SMS somewhere; a fixed-term one has no room to wait on it.
    assetLines.push(`        ↳ *Action:* finish and submit the *A2P 10DLC registration* in this sub-account. The snapshot covers most of the setup, but SMS (event invites, RSVP reminders, follow-ups) cannot send until the registration is approved, which takes days.`);
  }

  const platformLine = websiteSection(profile);

  // Domain to reference in the human notes: the purchased one if we have it.
  const purchasedDomain = (out('namecheap.purchase_domain').domain as string | undefined) || (r.domain as string | undefined) || '';
  const brandedHost = config.ghl.brandedDns().host || 'go';
  const assignedInbox = profile.warmup_inbox as string | undefined;
  const done = (s: string | undefined) => s === 'succeeded' || s === 'simulated';

  const STACK: [string, string][] = [
    ['namecheap.purchase_domain', 'Domain purchase'],
    ['mailgun.add_domain', 'Mailgun sending domain'],
    ['mailgun.tracking', 'Mailgun tracking settings'],
    ['dns.mailgun_records', 'DNS (Mailgun records)'],
    ['dns.ghl_records', 'DNS (GHL branded)'],
    ['mailgun.verify', 'Mailgun verification'],
    ['warmup.enroll', 'Inbox warmup'],
  ];
  const stackLines: string[] = [];
  for (const [k, label] of STACK) {
    const s = stat(k);
    // Runs from before the tracking step existed have no row for it: say nothing.
    if (k === 'mailgun.tracking' && !byKey.has(k)) continue;
    let line = `${rollupEmoji(s)}  ${label}`;
    if (k === 'namecheap.purchase_domain' && s === 'succeeded' && out(k).domain) line += `: \`${out(k).domain}\``;
    if (k === 'mailgun.verify' && s === 'succeeded') line += `: ${out(k).verified ? 'verified' : `${out(k).state ?? 'pending'} (propagating)`}`;
    if (k === 'dns.mailgun_records' && done(s)) line += dmarcNote(out(k).dmarc) + mxNote(out(k).mx, stat('mailgun.verify') === 'succeeded' ? out('mailgun.verify') : null) + dkimNote(stat('mailgun.verify') === 'succeeded' ? out('mailgun.verify') : null);
    if (k === 'mailgun.tracking' && s === 'succeeded') {
      line += stat('mailgun.tracking_https') === 'succeeded'
        ? ': click off, opens on, unsubscribe off, https'
        : ': click off, opens on, unsubscribe off; tracking switches to https once Mailgun issues its certificate';
    }
    if ((s === 'flagged' || s === 'failed') && err(k)) line += ` — ${err(k)}`;
    stackLines.push(line);

    // Plain-English action notes so the whole team knows what to do next.
    if (k === 'dns.ghl_records' && done(s) && purchasedDomain) {
      stackLines.push(`        ↳ *Action:* the branded domain is *${brandedHost}.${purchasedDomain}*. In this client's GHL sub-account go to *Settings → Business Profile* and add *${brandedHost}.${purchasedDomain}* as the branded domain.`);
    }
    // The engine makes mg.<domain> in MMW's own Mailgun account and writes its
    // DNS, but nothing connects it to the client's ClinicWhiz (GHL) sub-account,
    // so the sub-account keeps sending from LeadConnector's shared sender. The
    // connect needs MMW's Mailgun API key, so it is Tyler's step. It is done in
    // the AGENCY view: Settings > Email Services > Sub-account Settings tab,
    // the client's pencil icon > Mailgun, API key, domain (how Dermagnify's
    // mg.dermagnifypx.com is set up). The sub-account's own Email Services page
    // cannot do it: its "+ Add Service" has no Mailgun, and its Dedicated
    // Domains registers the domain in LeadConnector's own Mailgun, which fails
    // for a domain that already lives in MMW's (The Young Lab, 2026-12-16).
    if (k === 'mailgun.verify' && s === 'succeeded') {
      const v = out(k);
      const mg = (typeof v.domain === 'string' && v.domain) || (purchasedDomain ? `mg.${purchasedDomain}` : '');
      if (mg) {
        stackLines.push(
          `        ↳ *Action:* for Tyler, since it needs MMW's Mailgun API key: connect *${mg}* as this client's ClinicWhiz (GHL) sending domain${v.verified ? '' : ', once Mailgun shows it verified'}. ` +
            `In the *agency* view open ${val('https://app.medicalmarketingwhiz.com/settings/email_services', 'Settings → Email Services')} → *Sub-account Settings* tab, search for this client, click its pencil icon, choose *Mailgun*, enter the API key, pick *${mg}* and Save. The sub-account then shows it as its default provider. ` +
            `Do NOT use *Dedicated Domains*: that registers the domain in LeadConnector's own Mailgun, which fails because the domain already lives in MMW's Mailgun. ` +
            `Until it is connected, the sub-account sends from LeadConnector's shared sender.`,
        );
      }
    }
    if (k === 'warmup.enroll' && done(s)) {
      const inbox = assignedInbox ? `*${assignedInbox}*` : 'the assigned inbox';
      stackLines.push(`        ↳ *Action:* the engine picked the next inbox in the rotation: ${inbox}. Attach *${purchasedDomain || 'the new domain'}* to it by opening this run in the dashboard and clicking *Warmup setup* for the SMTP values to paste in.`);
    }
  }
  const allStackSimulated = STACK.every(([k]) => stat(k) === 'simulated' || stat(k) === undefined);

  const returningLines = returningClientLines(r, byKey, prior, asLinks);

  return { client, dashboardLine, assetLines, platformLine, stackLines, allStackSimulated, returningLines };
}

/**
 * Plain-text roll-up for copy-paste into Slack (used when a run has no channel
 * to auto-post to). Raw URLs + *bold* + emoji render correctly when pasted.
 */
export async function buildWave1RollupText(runId: string): Promise<string> {
  const { r, byKey, prior } = await loadRollupData(runId);
  const c = buildWave1Content(r, byKey, false, prior);
  return [
    `✅ Wave 1 complete — ${c.client}`,
    `Account setup is done. Lines marked "↳ Action" need a quick human step. When the client's MMW onboarding form comes in, it gets posted to this channel - that's the last automated step.`,
    ...(c.returningLines.length ? [``, ...c.returningLines] : []),
    ...(c.dashboardLine ? [``, c.dashboardLine] : []),
    ``,
    `📦 Assets created`,
    ...c.assetLines,
    ``,
    c.platformLine,
    ``,
    `🌐 Domain & email stack${c.allStackSimulated ? ' (simulated — pinned dry)' : ''}`,
    ...c.stackLines,
    ``,
    `OnboardEngine · run ${r.id}`,
  ].join('\n');
}

async function wave1RollupReal(ctx: StepContext): Promise<Record<string, unknown>> {
  // Re-read the run: sibling steps wrote ids onto it after our snapshot was taken.
  const { r, byKey, prior } = await loadRollupData(ctx.run.id);
  const channel = r.slack_channel_id as string | undefined;
  if (!channel) return { posted: false, reason: 'no slack channel on run' };

  const c = buildWave1Content(r, byKey, true, prior);
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: `✅ Wave 1 complete — ${c.client}`, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: `Account setup is done. Lines marked *↳ Action* need a quick human step. When the client's *MMW onboarding form* comes in, it gets posted to this channel — that's the last automated step.` } },
    // Right under the intro, above the dashboard link: whether this practice is
    // a returning client decides how the team should read everything below.
    ...(c.returningLines.length ? [{ type: 'section', text: { type: 'mrkdwn', text: c.returningLines.join('\n') } }] : []),
    ...(c.dashboardLine ? [{ type: 'section', text: { type: 'mrkdwn', text: c.dashboardLine } }] : []),
    { type: 'divider' },
    { type: 'section', text: { type: 'mrkdwn', text: `:package: *Assets created*\n${c.assetLines.join('\n')}` } },
    { type: 'divider' },
    { type: 'section', text: { type: 'mrkdwn', text: c.platformLine } },
    { type: 'divider' },
    { type: 'section', text: { type: 'mrkdwn', text: `:globe_with_meridians: *Domain & email stack*${c.allStackSimulated ? ' _(simulated — pinned dry)_' : ''}\n${c.stackLines.join('\n')}` } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `OnboardEngine · run \`${r.id}\`` }] },
  ];
  const fallback = `Wave 1 complete — ${c.client}: ${c.assetLines.length} assets.`;

  const res = await callApi<any>(ctx, `${SLACK}/chat.postMessage`, 'slack.chat.postMessage', {
    method: 'POST',
    headers: authHeader(),
    json: { channel, text: fallback, blocks },
  });
  if (!res.body?.ok) throw new Error(`slack.chat.postMessage: ${res.body?.error ?? 'unknown'}`);
  return { posted: true, ts: res.body.ts, assets: c.assetLines.length };
}

async function wave1RollupDry(ctx: StepContext): Promise<Record<string, unknown>> {
  await authProbe(ctx);
  return simulated({ posted: false, note: 'would post the Wave 1 asset roll-up to the client channel' });
}

export const slackSteps: Step[] = [
  {
    key: 'slack.create_channel', wave: 1, safetyClass: 'reversible-write', dependsOn: [], maxAttempts: 3,
    isApplicable: () => true, runReal: createChannelReal, runDry: createChannelDry,
  },
  {
    key: 'slack.post_sale_summary', wave: 1, safetyClass: 'reversible-write',
    dependsOn: ['slack.create_channel', 'profile.normalize_intake'], maxAttempts: 3,
    isApplicable: () => true, runReal: postSaleSummaryReal, runDry: postSaleSummaryDry,
  },
  {
    key: 'slack.post_intake_profile', wave: 1, safetyClass: 'reversible-write',
    dependsOn: ['slack.create_channel', 'profile.normalize_intake'], maxAttempts: 3,
    isApplicable: () => true, runReal: postProfileReal, runDry: postProfileDry,
  },
  {
    // The onboarding form's delivery to Slack - the last step of the whole
    // pipeline. Both deps are SOFT on purpose:
    //   - normalize orders the two steps (so the post can use the tidy canonical
    //     grouping when normalization worked) without ever letting a
    //     normalization failure swallow the form;
    //   - create_channel matters when the form arrives while Wave 1 is still
    //     running - waiting for it means the post lands in the client's channel
    //     rather than the fallback. Absent from the run (a standalone clientform
    //     run has no Wave 1 steps) it's simply ignored.
    key: 'slack.post_clientform_profile', wave: 2, safetyClass: 'reversible-write',
    dependsOn: [], softDependsOn: ['profile.normalize_clientform', 'slack.create_channel'], maxAttempts: 3,
    isApplicable: (run) => !!run.raw_clientform_json,
    runReal: postClientFormReal, runDry: postClientFormDry,
  },
  {
    // Posts last, after every Wave 1 asset step has finished. These are SOFT
    // deps: the roll-up waits for them to be terminal but is never blocked by a
    // failure, so it always posts and can flag whatever errored ("nice catch").
    // It does hard-depend on the channel since it has nowhere to post without it.
    key: 'slack.wave1_rollup', wave: 1, safetyClass: 'reversible-write',
    dependsOn: ['slack.create_channel'],
    softDependsOn: [
      'hubspot.upsert', 'whizhq.ghl_customer', 'clickup.clone_template', 'clickup.onboarding_list', 'clickup.master_tracker',
      'clickup.client_work', 'whizhq.clickup_folder',
      'drive.create_folders', 'ghl.provision_subaccount', 'crawl.detect_platform',
      // The client dashboard link comes from here. NOT whizhq.site_bootstrap or
      // whizhq.crawl_report: crawl_report waits on this roll-up so it can reply
      // in its thread, and soft-depending back on either would deadlock both.
      'whizhq.create_client',
      'namecheap.purchase_domain', 'dns.ghl_records', 'dns.mailgun_records', 'mailgun.add_domain', 'mailgun.tracking', 'mailgun.verify', 'warmup.enroll',
    ],
    maxAttempts: 3, isApplicable: () => true, runReal: wave1RollupReal, runDry: wave1RollupDry,
  },
];
