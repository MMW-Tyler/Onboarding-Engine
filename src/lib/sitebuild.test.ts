import { describe, it, expect } from 'vitest';
import { detectHosting, detectFramework, aiBuildSigns, aiVerdict, detectForms, deadWidgets } from './sitebuild.js';

// The shape of the first AI-generated client site (Nov 2026), cut down: one
// HTML file, every style and script inline, patch blocks, a contact form in a
// role="dialog" pop-up, a VIP sign-up, and a booking widget that cannot submit.
const AI_SITE = `<!DOCTYPE html><html><head><title>Practice</title>
<style>body{margin:0}</style>
<style id="ph-final-button-centering-fix-20261103">#a{text-align:center}</style>
<style id="section3-uniform-cards-final">.c{display:grid}</style>
<script id="ph-mobile-nav-script">document.querySelector('nav')</script>
<script type="application/ld+json">{"@type":"MedicalOrganization"}</script>
</head><body>
<a href="https://www.google.com/search?q=dr+review&rlz=1C1UEAD&gs_lcrp=EgZjaHJvbWU&sourceid=chrome">Reviews</a>
<form id='promessa-vip-signup' method='POST' name='vip-list' novalidate>
  <input name="form-name" type="hidden" value="vip-list"/>
  <input name="fullName" type="text"/><input name="email" type="email"/><input name="phone" type="tel"/>
  <p>Be first to book an appointment when we open.</p>
  <button type="submit">Join Our VIP List</button>
</form>
<div class="booking">
  <input id="booking-date" type="date"/><input id="booking-name" type="text"/><input id="booking-email" type="email"/>
  <button class="booking-checkout" disabled="" type="button">Secure booking &amp; payment, available after Wix integration</button>
</div>
<section aria-hidden="true" aria-modal="true" class="ph-modal" id="contact-form" role="dialog">
  <div class="ph-contact-wrap"><h2>Contact Us</h2>
  <form aria-label='Contact Us form' id='ph-contact-inquiry' method='POST' name='contact'>
    <input type="hidden" name="form-name" value="contact"/><input name="bot-field"/>
    <input id="ph-name" name="name" type="text"/ required>
    <input id="ph-email" name="email" type="email"/ required>
    <textarea name="message"></textarea><button type="submit">Send Message</button>
  </form></div>
</section>
<script>fetch('/',{method:'POST'})</script>
</body></html>`;

const WP_SITE = `<html><head><link rel="stylesheet" href="/wp-content/themes/hello/style.css">
<script src="/wp-includes/js/jquery/jquery.min.js"></script></head><body>
<form role="search" action="/"><input name="s" type="search"></form>
<form class="wpcf7-form" action="/contact/#wpcf7-f1"><input name="your-name"><textarea name="your-message"></textarea></form>
<iframe src="https://api.leadconnectorhq.com/widget/form/abc123" title="Contact form"></iframe>
</body></html>`;

describe('detectHosting', () => {
  it('reads the host from headers or the address', () => {
    expect(detectHosting({ server: 'Netlify', 'x-nf-request-id': '01M8' }, 'https://promessahealth.com/')).toMatchObject({ host: 'Netlify', codeHost: true });
    expect(detectHosting({ 'x-vercel-id': 'iad1::abc' }, 'https://x.com/')).toMatchObject({ host: 'Vercel' });
    expect(detectHosting({}, 'https://my-site.lovable.app/')).toMatchObject({ host: 'Lovable' });
    expect(detectHosting({ 'x-kinsta-cache': 'HIT' }, 'https://x.com/')).toMatchObject({ host: 'Kinsta', codeHost: false });
    expect(detectHosting({ server: 'nginx' }, 'https://x.com/')).toBeNull();
  });
});

describe('detectFramework', () => {
  it('names common app frameworks and stays quiet on plain HTML', () => {
    expect(detectFramework('<script src="/_next/static/chunks/main.js"></script>')).toBe('Next.js');
    expect(detectFramework('<script type="module" crossorigin src="/assets/index-B4xk2.js"></script>')).toBe('React app (Vite)');
    expect(detectFramework(AI_SITE)).toBeNull();
  });
});

describe('aiBuildSigns', () => {
  it('lists the signs on a hand-pasted, patched, AI-made page', () => {
    const signs = aiBuildSigns(AI_SITE);
    const ids = signs.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['all_inline', 'patch_blocks', 'placeholder', 'browser_link', 'broken_html']));
    expect(signs.find((s) => s.id === 'patch_blocks')!.label).toContain('ph-final-button-centering-fix-20261103');
    expect(signs.find((s) => s.id === 'placeholder')!.label).toContain('available after Wix integration');
    expect(aiVerdict(signs)).toBe('likely');
  });

  it('trusts the tool saying so on its own', () => {
    const signs = aiBuildSigns('<html><head><script src="https://cdn.gpteng.co/gptengineer.js"></script><link rel="stylesheet" href="/a.css"></head></html>');
    expect(signs.map((s) => s.id)).toContain('says_ai');
    expect(aiVerdict(signs)).toBe('likely');
  });

  it('finds nothing on an ordinary built site', () => {
    expect(aiBuildSigns(WP_SITE)).toEqual([]);
    expect(aiVerdict([])).toBeNull();
  });
});

describe('detectForms', () => {
  it('finds a pop-up contact form and a sign-up form, both on Netlify Forms', () => {
    const forms = detectForms(AI_SITE);
    expect(forms).toHaveLength(2);
    expect(forms[0]).toMatchObject({ purpose: 'Email sign-up', label: 'vip-list', handler: 'Netlify Forms', inPopup: false });
    expect(forms[1]).toMatchObject({ purpose: 'Contact', label: 'Contact Us form', handler: 'Netlify Forms', inPopup: true });
    expect(forms[1]!.fields).toEqual(['name', 'email', 'message']);
  });

  it('skips search forms and counts embedded form-service iframes', () => {
    const forms = detectForms(WP_SITE);
    expect(forms.map((f) => [f.purpose, f.handler, f.embedded])).toEqual([
      ['Contact', 'Contact Form 7', false],
      ['Contact', 'GoHighLevel', true],
    ]);
  });

  it('marks a form inside a <dialog> as a pop-up and one after it as not', () => {
    const forms = detectForms('<dialog id="x"><form name="contact"><textarea name="message"></textarea></form></dialog><form name="newsletter"><input name="email"></form>');
    expect(forms.map((f) => f.inPopup)).toEqual([true, false]);
  });
});

describe('deadWidgets', () => {
  it('reports fields outside any form with a disabled button', () => {
    const w = deadWidgets(AI_SITE);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('3 input fields outside any form');
    expect(w[0]).toContain('available after Wix integration');
  });

  it('is quiet when every field is inside a form', () => {
    expect(deadWidgets(WP_SITE)).toEqual([]);
  });
});
