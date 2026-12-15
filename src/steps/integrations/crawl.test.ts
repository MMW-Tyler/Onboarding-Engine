import { describe, it, expect } from 'vitest';
import { scorePlatforms } from './crawl.js';

const best = (html: string, headers: Record<string, string> = {}, url = 'https://example.com/') => scorePlatforms(html, headers, url)[0];
const TAILWIND = '<style>.w-4{width:1rem}.w-1\\.5{width:.375rem}.w-full{width:100%}.w-\\(--anchor-width\\){width:var(--anchor-width)}</style><div class="w-full w-4">';

describe('scorePlatforms - names the site builder from its own markers', () => {
  it('does not read Tailwind width classes as Webflow', () => {
    expect(best(TAILWIND)).toBeUndefined();
  });
  it('calls a Duda site Duda when it also ships Tailwind (womenspaininstitute.com, Dec 2026)', () => {
    const html = `${TAILWIND}<img src="https://lirp.cdn-website.com/abc/dms3rep/multi/logo.png"><script src="https://ms-cdn.multiscreensite.com/vibe-lambda/latest/res/js/vibe-libs.js"></script>`;
    expect(best(html)).toMatchObject({ platform: 'Duda', hits: 2 });
    expect(scorePlatforms(html, {}, 'https://example.com/').map((s) => s.platform)).toEqual(['Duda']);
  });
  it('still recognizes the classic Duda editor', () => {
    expect(best('<script>window._dm_gaq=[]</script><img src="https://irp.cdn-website.com/x.png">')).toMatchObject({ platform: 'Duda', hits: 2 });
  });
  it('still recognizes Webflow', () => {
    const html = '<html data-wf-domain="www.example.com" data-wf-page="1" data-wf-site="2"><head><meta content="Webflow" name="generator"/><link href="https://cdn.prod.website-files.com/2/css/site.css" rel="stylesheet">';
    expect(best(html)?.platform).toBe('Webflow');
    expect(best(html)?.hits).toBeGreaterThanOrEqual(2);
    expect(best('<meta content="Webflow" name="generator"/>')?.platform).toBe('Webflow');
    expect(best('<link href="https://assets-global.website-files.com/2/css/site.css">')?.platform).toBe('Webflow');
    expect(best('<p>hi</p>', {}, 'https://demo.webflow.io/')?.platform).toBe('Webflow');
  });
  it('keeps WordPress ahead of a page that only embeds one Webflow asset', () => {
    const html = '<meta name="generator" content="WordPress 7.2"><script src="/wp-content/a.js"></script><script src="/wp-includes/b.js"></script><img src="https://cdn.prod.website-files.com/x.png">';
    expect(best(html)?.platform).toBe('WordPress');
  });
  it('does not read an embedded HubSpot form as a HubSpot site', () => {
    expect(best('<script src="https://js.hsforms.net/forms/embed/v2.js"></script><script src="https://js.hscollectedforms.net/collectedforms.js"></script>')).toBeUndefined();
    expect(best('<meta name="generator" content="HubSpot"><script src="/hs/hsstatic/cos-i18n/static-1.53/bundles/project.js"></script>')).toMatchObject({ platform: 'HubSpot CMS', hits: 2 });
  });
  it('reads headers', () => {
    expect(best('<p>hi</p>', { 'x-shopid': '123' })?.platform).toBe('Shopify');
  });
});
