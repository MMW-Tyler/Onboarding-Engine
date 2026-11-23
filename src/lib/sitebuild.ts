/**
 * What a client's site is built from when no CMS or site builder matches, and
 * what forms it has. Pure (no network) so it can be tested on saved HTML.
 *
 * Why (Nov 2026): more prospects arrive with sites they made themselves with
 * Claude, ChatGPT, Lovable, Bolt or v0. Those have no CMS, so the platform
 * fingerprint came back "unknown", and the forms were missed because they sit
 * in pop-ups or post to the host (Netlify Forms) instead of a form plugin.
 * Promessa Health was the first: one hand-written HTML page on Netlify, 59
 * separate <style> blocks, patch blocks named like
 * "ph-final-button-centering-fix-20261103", a Contact Us form inside a
 * role="dialog" pop-up, and a booking widget whose button said "available
 * after Wix integration".
 *
 * "Likely AI-built" is a judgment from named signs, never a certainty. The
 * roll-up always lists the signs so a person can see why.
 */

/** crawl.detect_platform's platform name for a site with no CMS or builder. */
export const CUSTOM_CODE = 'Custom code (no CMS)';

/** Platforms in crawl.ts SIGNATURES that are AI site builders. */
export const AI_BUILDERS = new Set(['Lovable', 'Bolt', 'v0', 'Replit', 'Base44', 'Durable']);

// --- Hosting ---------------------------------------------------------------

interface HostSig {
  name: string;
  /** A static or app host: no CMS of its own, so the code IS the site. */
  codeHost: boolean;
  headers?: [string, RegExp][];
  url?: RegExp;
}

const HOSTS: HostSig[] = [
  { name: 'Netlify', codeHost: true, headers: [['server', /netlify/i], ['x-nf-request-id', /.+/]], url: /\.netlify\.app/i },
  { name: 'Vercel', codeHost: true, headers: [['server', /vercel/i], ['x-vercel-id', /.+/], ['x-vercel-cache', /.+/]], url: /\.vercel\.app/i },
  { name: 'GitHub Pages', codeHost: true, headers: [['server', /^github\.com$/i]], url: /\.github\.io/i },
  { name: 'Cloudflare Pages', codeHost: true, url: /\.pages\.dev/i },
  { name: 'Render', codeHost: true, headers: [['x-render-origin-server', /.+/], ['rndr-id', /.+/]], url: /\.onrender\.com/i },
  { name: 'Firebase Hosting', codeHost: true, url: /\.(web\.app|firebaseapp\.com)/i },
  { name: 'AWS Amplify', codeHost: true, url: /\.amplifyapp\.com/i },
  { name: 'Replit', codeHost: true, url: /\.(replit\.app|repl\.co)/i },
  { name: 'Lovable', codeHost: true, url: /\.lovable\.app/i },
  { name: 'Fly.io', codeHost: true, headers: [['fly-request-id', /.+/], ['server', /^fly\//i]], url: /\.fly\.dev/i },
  { name: 'Heroku', codeHost: true, headers: [['via', /vegur/i]], url: /\.herokuapp\.com/i },
  { name: 'Hostinger', codeHost: false, headers: [['platform', /hostinger/i], ['server', /^hcdn$/i]] },
  { name: 'Kinsta', codeHost: false, headers: [['x-kinsta-cache', /.+/]] },
  { name: 'WP Engine', codeHost: false, headers: [['x-powered-by', /wp engine/i], ['wpe-backend', /.+/]] },
  { name: 'SiteGround', codeHost: false, headers: [['host-header', /siteground|192fc2e7e50945beb8231a492d6a8024/i]] },
  { name: 'AWS (S3 / CloudFront)', codeHost: true, headers: [['server', /AmazonS3/i]] },
];

export interface Hosting {
  host: string;
  codeHost: boolean;
  evidence: string;
}

/** Where the site is served from, from response headers and the final URL. */
export function detectHosting(headers: Record<string, string>, finalUrl: string): Hosting | null {
  for (const h of HOSTS) {
    for (const [name, re] of h.headers ?? []) {
      const v = headers[name];
      if (v && re.test(v)) return { host: h.name, codeHost: h.codeHost, evidence: `header ${name}: ${v.slice(0, 60)}` };
    }
    if (h.url?.test(finalUrl)) return { host: h.name, codeHost: h.codeHost, evidence: `address ${finalUrl}` };
  }
  return null;
}

// --- Code framework --------------------------------------------------------

const FRAMEWORKS: [string, RegExp][] = [
  ['Next.js', /\/_next\/static\/|__NEXT_DATA__/],
  ['Nuxt', /\/_nuxt\/|__NUXT__/],
  ['Gatsby', /id="___gatsby"/],
  ['Astro', /<astro-island|\/_astro\//],
  ['SvelteKit', /__sveltekit|\/_app\/immutable\//],
  ['React app (Vite)', /<script[^>]+type=["']module["'][^>]+src=["'][^"']*\/assets\/index-[\w-]+\.js/i],
  ['React app (Create React App)', /\/static\/js\/main\.[a-f0-9]{6,}\.(chunk\.)?js/],
  ['Angular', /\bng-version=/],
  ['Vue app', /\bdata-v-[a-f0-9]{6,}\b|id="app"[^>]*data-v-app/],
];

export function detectFramework(html: string): string | null {
  return FRAMEWORKS.find(([, re]) => re.test(html))?.[0] ?? null;
}

// --- Signs of an AI-generated build ---------------------------------------

export interface BuildSign {
  id: string;
  /** Plain-English sentence for the roll-up. */
  label: string;
}

/** Text with scripts, styles, comments and tags removed: what a visitor reads. */
function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

const quote = (s: string, max = 60) => `"${s.trim().replace(/\s+/g, ' ').slice(0, max)}"`;

/**
 * Named signs that a no-CMS site was generated by an AI tool, then patched by
 * hand or by more prompting. Each is something a person can check in the page
 * source. Only meaningful when no CMS or site builder matched.
 */
export function aiBuildSigns(html: string): BuildSign[] {
  const signs: BuildSign[] = [];
  const text = visibleText(html);

  // The tool said so itself.
  const said =
    html.match(/generated (?:by|with|using) (?:chatgpt|claude|gpt-?\d?|copilot|gemini|lovable|bolt|v0|cursor|windsurf|replit)/i)?.[0] ??
    html.match(/data-lov-id|lovable-tagger|gptengineer|cdn\.gpteng\.co/i)?.[0] ??
    null;
  if (said) signs.push({ id: 'says_ai', label: `The code says an AI tool made it (${quote(said, 40)})` });

  // Everything pasted inline into one HTML file, often in many separate pieces.
  const styleBlocks = (html.match(/<style\b/gi) ?? []).length;
  const inlineScripts = (html.match(/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>/gi) ?? []).length;
  const externalScripts = (html.match(/<script[^>]+\bsrc=/gi) ?? []).length;
  const externalCss = (html.match(/<link[^>]+rel=["']?stylesheet/gi) ?? []).filter((l) => !/fonts\.googleapis|fonts\.bunny/i.test(l)).length;
  if (externalCss === 0 && externalScripts === 0 && styleBlocks + inlineScripts >= 4) {
    signs.push({
      id: 'all_inline',
      label: `All CSS and JavaScript is pasted into the page itself (${styleBlocks} style blocks, ${inlineScripts} scripts, no separate files)`,
    });
  } else if (styleBlocks >= 15) {
    signs.push({ id: 'many_styles', label: `${styleBlocks} separate style blocks in one page (pieces added one at a time)` });
  }

  // Patch-on-patch: style/script blocks named "final", "fix", "override", or dated.
  const patchIds = [...html.matchAll(/<(?:style|script)[^>]+\bid=["']([^"']+)["']/gi)]
    .map((m) => m[1]!)
    .filter((id) => /(^|[-_])(final|fix|fixes|hotfix|patch|override|overrides|v\d+|updated?)([-_]|$)|20\d{6}/i.test(id));
  if (patchIds.length) {
    signs.push({ id: 'patch_blocks', label: `Code blocks named like patches (${patchIds.slice(0, 2).map((s) => quote(s, 50)).join(', ')}${patchIds.length > 2 ? `, +${patchIds.length - 2} more` : ''})` });
  }

  // Tailwind from its CDN is the prototype setup AI tools hand out.
  if (/cdn\.tailwindcss\.com/i.test(html)) signs.push({ id: 'tailwind_cdn', label: 'Tailwind loaded from its CDN script (a prototype setup, not for production)' });

  // Placeholder content left live.
  const placeholder =
    text.match(/available (?:after|once|when) [\w\s]{1,30}integration/i)?.[0] ??
    text.match(/lorem ipsum/i)?.[0] ??
    text.match(/\[(?:your|insert|add|placeholder)[^\]]{0,30}\]/i)?.[0] ??
    text.match(/\b(?:TODO|FIXME)\b[^.]{0,30}/)?.[0] ??
    text.match(/\(?555\)?[\s.-]555[\s.-]\d{4}/)?.[0] ??
    null;
  if (placeholder) signs.push({ id: 'placeholder', label: `Placeholder content left on the live site (${quote(placeholder)})` });

  // Links copied out of a browser's address bar.
  if (/href=["']https?:\/\/(?:www\.)?google\.[a-z.]+\/search\?[^"']*(?:[?&](?:rlz|gs_lcrp|sourceid)=)/i.test(html)) {
    signs.push({ id: 'browser_link', label: 'A Google search URL pasted as a link, tracking codes and all (copied from a browser address bar)' });
  }

  // Broken markup a builder would never produce: attributes after a self-closing slash.
  const broken = html.match(/<(?:input|img|meta|link)\b[^>]*["'](\/\s+[a-z-]+[^>]*>)/i)?.[1];
  if (broken) signs.push({ id: 'broken_html', label: `Broken HTML a site builder would not write (a tag ending ${quote(broken, 30)})` });

  // Mixed quoting: pieces pasted in from different generations.
  const single = (html.match(/<[a-z]+\s[^>]*\b(?:id|class|name)='[^']*'/gi) ?? []).length;
  const double = (html.match(/<[a-z]+\s[^>]*\b(?:id|class|name)="[^"]*"/gi) ?? []).length;
  if (single >= 3 && double >= 3) signs.push({ id: 'mixed_styles', label: 'Mixed code styles (pieces pasted in from different sources)' });

  return signs;
}

/** "likely" at 3+ signs or when the code says so, "possible" at 1-2. */
export function aiVerdict(signs: BuildSign[]): 'likely' | 'possible' | null {
  if (signs.some((s) => s.id === 'says_ai') || signs.length >= 3) return 'likely';
  return signs.length ? 'possible' : null;
}

// --- Forms -----------------------------------------------------------------

export interface SiteForm {
  /** Contact, Email sign-up, Booking, Search or Form. */
  purpose: string;
  /** The form's own name: aria-label, name, id or heading-ish text. */
  label: string | null;
  /** Where submissions go: Netlify Forms, GoHighLevel, HubSpot, mailto, ... */
  handler: string;
  /** Inside a pop-up (role=dialog, aria-modal, <dialog>, or a modal/popup wrapper). */
  inPopup: boolean;
  /** Embedded through an iframe from a form service. */
  embedded: boolean;
  fields: string[];
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const POPUP_ATTRS = /role=["']?(?:dialog|alertdialog)|aria-modal=["']?true|\b(?:class|id)=["'][^"']*(?:modal|popup|pop-up|lightbox|dialog)[^"']*["']/i;

const IFRAME_FORMS: [string, RegExp][] = [
  ['GoHighLevel', /leadconnectorhq\.com\/widget\/(?:form|survey|booking)|msgsndr\.com|link\.[\w.-]+\/widget\/form/i],
  ['Jotform', /jotform\.com/i],
  ['Typeform', /typeform\.com/i],
  ['Google Forms', /docs\.google\.com\/forms/i],
  ['HubSpot', /share\.hsforms\.com|hsforms\.net/i],
  ['Cognito Forms', /cognitoforms\.com/i],
  ['Formstack', /formstack\.com/i],
  ['Tally', /tally\.so/i],
  ['IntakeQ', /intakeq\.com/i],
  ['Calendly', /calendly\.com/i],
  ['Acuity', /acuityscheduling\.com/i],
];

function attr(tag: string, name: string): string | null {
  return tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(1).find((v) => v != null) ?? null;
}

function handlerOf(openTag: string, inner: string): string {
  const action = attr(openTag, 'action') ?? '';
  if (/\b(?:data-)?netlify\b/i.test(openTag) || /name=["']form-name["']/i.test(inner)) return 'Netlify Forms';
  if (/leadconnectorhq|msgsndr|gohighlevel/i.test(action + inner)) return 'GoHighLevel';
  if (/hsforms|hubspot/i.test(action)) return 'HubSpot';
  if (/formspree\.io/i.test(action)) return 'Formspree';
  if (/getform\.io|basin\.|formsubmit\.co|web3forms|staticforms/i.test(action)) return `form service (${action.replace(/^https?:\/\//, '').split('/')[0]})`;
  if (/^mailto:/i.test(action)) return 'mailto (opens the visitor\'s email app)';
  if (/wpcf7/i.test(openTag + inner)) return 'Contact Form 7';
  if (/gform_|gravityforms/i.test(openTag + inner)) return 'Gravity Forms';
  if (/wpforms/i.test(openTag)) return 'WPForms';
  if (/elementor-form/i.test(openTag)) return 'Elementor Forms';
  if (/list-manage\.com/i.test(action)) return 'Mailchimp';
  if (action && /^https?:/i.test(action)) return `posts to ${action.replace(/^https?:\/\//, '').split(/[/?#]/)[0]}`;
  return action && action !== '#' ? `posts to ${action}` : 'page script (no action set)';
}

function purposeFromText(s: string, hasMessage: boolean): string | null {
  if (/book|appointment|schedul|reserv/.test(s)) return 'Booking';
  if (/vip|newsletter|subscri|sign ?up|signup|waitlist|wait list|mailing list|join our/.test(s) && !hasMessage) return 'Email sign-up';
  if (/contact|inquir|enquir|message|question|get in touch/.test(s)) return 'Contact';
  return null;
}

/** The form's own name decides first; its fields and inner text only break a tie. */
function purposeOf(label: string, fields: string[], inner: string): string {
  if (/role=["']search|type=["']search/i.test(inner) || (fields.length <= 2 && fields.some((f) => /^(q|s|search)$/i.test(f)))) return 'Search';
  const hasMessage = /<textarea/i.test(inner) || fields.some((f) => /message|comment|question/i.test(f));
  return (
    purposeFromText(label.toLowerCase(), hasMessage) ??
    purposeFromText(`${fields.join(' ')} ${inner.replace(/<[^>]+>/g, ' ')}`.toLowerCase(), hasMessage) ??
    'Form'
  );
}

/**
 * Every form on the page, with where it submits and whether it lives in a
 * pop-up. A small tag walker (not a full parser) tracks which elements are
 * open, so a form inside a closed-by-default modal is still found and marked.
 * Search forms are left out. Iframe-embedded forms from known services count.
 */
export function detectForms(html: string): SiteForm[] {
  const forms: SiteForm[] = [];
  // Strip what can hide tag-like text.
  const src = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, (m) => (/^<script[^>]*\bsrc=/i.test(m) ? m.replace(/>[\s\S]*$/, '></script>') : '<script></script>'))
    .replace(/<style\b[\s\S]*?<\/style>/gi, '<style></style>')
    .replace(/<!--[\s\S]*?-->/g, '');

  const stack: { tag: string; popup: boolean }[] = [];
  const tagRe = /<(\/?)([a-zA-Z][\w-]*)\b([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(src))) {
    const [whole, closing, rawName] = m;
    const name = rawName!.toLowerCase();
    const inPopup = () => stack.some((s) => s.popup);

    if (closing) {
      const at = stack.map((s) => s.tag).lastIndexOf(name);
      if (at >= 0) stack.length = at;
      continue;
    }

    if (name === 'form') {
      const end = src.indexOf('</form', tagRe.lastIndex);
      const inner = src.slice(tagRe.lastIndex, end < 0 ? undefined : end);
      const fields = [...inner.matchAll(/<(?:input|select|textarea)\b[^>]*>/gi)]
        .filter((f) => !/type=["']?(?:hidden|submit|button)/i.test(f[0]))
        .map((f) => attr(f[0], 'name') ?? attr(f[0], 'id') ?? attr(f[0], 'type') ?? 'field')
        .filter((n) => !/^(bot-field|website|honeypot|_gotcha)$/i.test(n));
      const label = attr(whole, 'aria-label') ?? attr(whole, 'name') ?? attr(whole, 'id');
      const purpose = purposeOf(label ?? '', fields, inner);
      if (purpose !== 'Search') {
        forms.push({ purpose, label, handler: handlerOf(whole, inner), inPopup: inPopup() || POPUP_ATTRS.test(whole), embedded: false, fields });
      }
    } else if (name === 'iframe') {
      const s = attr(whole, 'src') ?? attr(whole, 'data-src') ?? '';
      const svc = IFRAME_FORMS.find(([, re]) => re.test(s));
      if (svc) {
        const label = attr(whole, 'title') ?? attr(whole, 'id');
        const purpose = /booking|calendly|acuity/i.test(s + (label ?? '')) ? 'Booking' : purposeOf(label ?? '', [], '');
        forms.push({ purpose, label, handler: svc[0], inPopup: inPopup(), embedded: true, fields: [] });
      }
    }

    if (!VOID.has(name) && !/\/\s*$/.test(whole.slice(0, -1))) {
      stack.push({ tag: name, popup: name === 'dialog' || POPUP_ATTRS.test(whole) });
    }
  }
  return forms;
}

/**
 * Booking or contact widgets that are not forms: a group of input fields
 * outside any <form>, whose button cannot submit anywhere. Reports the
 * disabled buttons' text, the clearest sign the widget is a mock-up.
 */
export function deadWidgets(html: string): string[] {
  const noForms = html.replace(/<form\b[\s\S]*?<\/form>/gi, '');
  const loose = (noForms.match(/<(?:input|select|textarea)\b(?![^>]*type=["']?(?:hidden|search))[^>]*>/gi) ?? []).length;
  if (loose < 3) return [];
  const disabled = [...noForms.matchAll(/<button\b[^>]*\bdisabled\b[^>]*>([\s\S]{0,120}?)<\/button>/gi)]
    .map((b) => b[1]!.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return disabled.length
    ? disabled.slice(0, 2).map((t) => `${loose} input fields outside any form, button disabled: ${quote(t, 70)}`)
    : [`${loose} input fields outside any form (a widget that may not submit anywhere)`];
}
