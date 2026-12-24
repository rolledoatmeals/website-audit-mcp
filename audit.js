/**
 * Website audit engine.
 *
 * Fetches a public URL the way a phone would and reports what actually
 * costs a small business customers: whether the page loads fast, works
 * on a phone, can be found in search, lets someone get in touch, reads
 * like a human wrote it, and looks like it was built this decade.
 *
 * Runs standalone. No API key, no external service.
 */

import dns from 'node:dns/promises';
import net from 'node:net';

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const PRIVATE_V4 = [
  [10, 0, 0, 0, 8], [172, 16, 0, 0, 12], [192, 168, 0, 0, 16],
  [127, 0, 0, 0, 8], [169, 254, 0, 0, 16], [0, 0, 0, 0, 8],
  [100, 64, 0, 0, 10], [192, 0, 0, 0, 24], [198, 18, 0, 0, 15],
];

function v4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const asInt = ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
  return PRIVATE_V4.some(([a, b, c, d, bits]) => {
    const base = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (asInt & mask) === (base & mask);
  });
}

function v6Private(ip) {
  const s = ip.toLowerCase();
  return s === '::1' || s === '::' || s.startsWith('fe80') ||
    s.startsWith('fc') || s.startsWith('fd') || s.startsWith('::ffff:');
}

/** Refuse anything that could reach a private network. */
async function hostIsPublic(host) {
  if (net.isIP(host)) {
    return net.isIPv4(host) ? !v4Private(host) : !v6Private(host);
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    return false;
  }
  if (!addrs.length) return false;
  return addrs.every((a) => (a.family === 4 ? !v4Private(a.address) : !v6Private(a.address)));
}

async function urlAllowed(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return false;
  if (u.port && !['80', '443', ''].includes(u.port)) return false;
  return hostIsPublic(u.hostname);
}

/**
 * Read a response body, stopping at maxBytes. The stream is cancelled the
 * moment the cap is reached, so an enormous file costs at most maxBytes of
 * download rather than all of it.
 */
async function readCapped(res, maxBytes) {
  if (!res.body) return { buf: new Uint8Array(0), bytes: 0, truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - bytes;
    if (value.byteLength > room) {
      if (room > 0) chunks.push(value.subarray(0, room));
      bytes = maxBytes;
      truncated = true;
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
  }
  // Stops the download. Without this the rest keeps arriving in the background.
  if (truncated) await reader.cancel().catch(() => {});
  const buf = new Uint8Array(bytes);
  let at = 0;
  for (const c of chunks) { buf.set(c, at); at += c.byteLength; }
  return { buf, bytes, truncated };
}

/**
 * Fetch with per-hop revalidation, so a redirect cannot escape to a private host.
 *
 * `allowed` is the address check run before every hop. It exists as a
 * parameter only so the tests can aim this at a local server; nothing in the
 * audit or the MCP tool passes it, so production always uses urlAllowed.
 */
async function get(url, { method = 'GET', timeout = 12000, maxBytes = 3_000_000 } = {}, allowed = urlAllowed) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    if (!(await allowed(current))) return null;
    // One deadline per hop, covering the body as well as the headers. A server
    // that answers quickly and then drips the body would otherwise hang the audit.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    const started = Date.now();
    try {
      const res = await fetch(current, {
        method,
        redirect: 'manual',
        signal: ac.signal,
        headers: { 'user-agent': UA, accept: '*/*' },
      });
      const seconds = (Date.now() - started) / 1000;

      if (res.status >= 300 && res.status < 400) {
        // The body of a redirect is never read, so release the connection.
        if (res.body) await res.body.cancel().catch(() => {});
        const loc = res.headers.get('location');
        if (!loc) return null;
        current = new URL(loc, current).toString();
        continue;
      }

      let body = '';
      let bytes = Number(res.headers.get('content-length') || 0);
      let truncated = false;

      if (method !== 'HEAD') {
        const read = await readCapped(res, maxBytes);
        body = new TextDecoder('utf-8', { fatal: false }).decode(read.buf);
        bytes = read.bytes;
        truncated = read.truncated;
      } else if (!bytes) {
        // Some servers omit content-length on HEAD. Measure with a capped GET,
        // which runs on its own deadline, so this one is finished.
        clearTimeout(timer);
        const g = await get(current, { method: 'GET', timeout: 8000, maxBytes: 1_500_000 }, allowed);
        bytes = g ? g.bytes : 0;
      }

      return {
        url: current,
        status: res.status,
        headers: res.headers,
        body,
        bytes,
        truncated,
        seconds: Math.round(seconds * 100) / 100,
        secure: new URL(current).protocol === 'https:',
      };
    } catch {
      // Unreachable, timed out, or the body broke off part way. All the same
      // answer to the caller: this request did not work.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function absolute(base, rel) {
  try {
    if (!rel || rel.startsWith('data:')) return null;
    return new URL(rel, base).toString();
  } catch {
    return null;
  }
}

async function weigh(urls, limit, fetcher) {
  let total = 0;
  let heaviest = { kb: 0, url: '' };
  const list = [...new Set(urls)].slice(0, limit);
  const results = await Promise.all(
    list.map((u) => fetcher(u, { method: 'HEAD', timeout: 6000 }).catch(() => null))
  );
  results.forEach((r, i) => {
    if (!r || r.status !== 200 || !r.bytes) return;
    const kb = Math.round(r.bytes / 1024);
    total += kb;
    if (kb > heaviest.kb) heaviest = { kb, url: list[i] };
  });
  return { total, heaviest };
}

const AI_VOCAB = [
  'leverage', 'seamless', 'robust', 'cutting-edge', 'elevate', 'delve',
  'unlock the power', 'take it to the next level', "in today's fast-paced",
  'game-changer', 'tailored solutions', 'holistic approach', 'unparalleled',
  'bespoke solutions', 'empower your', 'revolutionize', 'transformative',
  'synergy', 'best-in-class', 'world-class',
];

const PLATFORMS = [
  ['Wix', /wixstatic\.com|_wixCIDX|parastorage\.com/i],
  ['Squarespace', /static1\.squarespace\.com|squarespace-cdn\.com|SQUARESPACE_CONTEXT/],
  ['GoDaddy Builder', /img1\.wsimg\.com/i],
  ['Duda', /irp\.cdn-website\.com|dudamobile/i],
  ['Shopify', /cdn\.shopify\.com/i],
  ['Webflow', /assets\.website-files\.com|data-wf-page/i],
  ['WordPress', /\/wp-content\/|\/wp-includes\//i],
];

const TYPE_LABELS = {
  local: 'Local business',
  ecommerce: 'Online store',
  portfolio: 'Portfolio or personal site',
  saas: 'Software or app',
};

/** The site types the audit knows. The one list everything else reads from. */
export const SITE_TYPES = Object.keys(TYPE_LABELS);

/**
 * Mixed content: http:// files that an HTTPS page actually loads. Only tags
 * that fetch something count. An ordinary <a href="http://..."> is a link to
 * another site, not a resource, and browsers do not warn about it.
 *
 * Kept in step with audit_insecure_resources() in the PHP copy.
 */
function insecureResources(html) {
  const found = new Set();
  const keep = (u) => {
    const v = u.trim();
    if (/^http:\/\//i.test(v)) found.add(v);
  };
  for (const m of html.matchAll(/<(?:script|img|iframe|video|audio|source|embed|track)\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) {
    keep(m[1]);
  }
  // A <link> only loads its href for some rel values. rel="canonical" or
  // rel="alternate" pointing at http:// is not a download.
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = tag.match(/\srel\s*=\s*["']([^"']*)["']/i)?.[1] || '';
    if (!/\b(stylesheet|icon|preload|modulepreload|manifest)\b/i.test(rel)) continue;
    const href = tag.match(/\shref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (href) keep(href);
  }
  for (const m of html.matchAll(/<(?:img|source)\b[^>]*?\ssrcset\s*=\s*["']([^"']+)["']/gi)) {
    for (const candidate of m[1].split(',')) keep(candidate.trim().split(/\s+/)[0]);
  }
  return [...found];
}

/**
 * Work out what kind of site this is. The same finding means different
 * things depending: a missing phone number is fatal for a body shop and
 * irrelevant for a portfolio.
 */
function detectType(html, visible) {
  const scores = Object.fromEntries(SITE_TYPES.map((t) => [t, 0]));
  const why = [];
  const bump = (k, n, reason) => { scores[k] += n; if (reason) why.push(reason); };

  if (/"@type"\s*:\s*"(Product|Offer|AggregateOffer)"/i.test(html)) bump('ecommerce', 5, 'product schema markup');
  const localSchema = html.match(/"@type"\s*:\s*"(LocalBusiness|Restaurant|Store|AutoRepair|Dentist|MedicalBusiness|HealthAndBeautyBusiness|ProfessionalService|HomeAndConstructionBusiness)"/i);
  if (localSchema) bump('local', 5, `${localSchema[1]} schema markup`);
  if (/"@type"\s*:\s*"SoftwareApplication"/i.test(html)) bump('saas', 5, 'software schema markup');
  if (/"@type"\s*:\s*"Person"/i.test(html) && !/"@type"\s*:\s*"(Product|LocalBusiness)"/i.test(html)) {
    bump('portfolio', 3, 'person schema markup');
  }

  if (/cdn\.shopify\.com|Shopify\.theme|woocommerce|bigcommerce|snipcart|\/cart\/add/i.test(html)) bump('ecommerce', 4, 'a storefront platform');
  if (/\b(add to cart|add to bag|shopping cart|proceed to checkout|view cart)\b/i.test(visible)) bump('ecommerce', 3, 'cart and checkout wording');
  if (/\$\s?\d{1,3}(?:[.,]\d{2})\b/.test(visible) && /\b(buy|shop|order)\b/i.test(visible)) bump('ecommerce', 2, 'listed prices with buy wording');

  const hasTel = /href=["']tel:/i.test(html);
  const hasAddr = /\b[A-Z]{2}\s*\d{5}\b/.test(html);
  if (hasTel && hasAddr) bump('local', 3, 'a phone number and street address');
  if (/google\.com\/maps|maps\.google/i.test(html)) bump('local', 2, 'an embedded map');
  if (/\b(hours|open today|mon(day)?\s*[-–]\s*fri|book (an )?appointment|schedule (a |an )?(visit|appointment|consultation)|walk[- ]ins)\b/i.test(visible)) {
    bump('local', 3, 'opening hours or appointment booking');
  }
  if (/\b(serving|proudly serving|areas we serve|service area)\b/i.test(visible)) bump('local', 2, 'a stated service area');

  if (/\b(start (your )?free trial|sign up free|get started free|book a demo|request a demo|no credit card required)\b/i.test(visible)) {
    bump('saas', 4, 'trial or demo calls to action');
  }
  if (/\b(per month|\/mo\b|per user|pricing plans|billed annually)\b/i.test(visible)) bump('saas', 2, 'subscription pricing language');
  if (/href=["'][^"']*\b(login|sign-?in|app\.|dashboard)/i.test(html)) bump('saas', 2, 'a login or app link');

  if (/\b(my portfolio|selected work|my work|case studies|about me|i'm a |i am a |hire me|resume|curriculum vitae)\b/i.test(visible)) {
    bump('portfolio', 3, 'portfolio or personal wording');
  }
  if (/\b(freelance|available for work|get in touch)\b/i.test(visible) && !hasAddr) bump('portfolio', 2, 'freelance or personal framing');

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [top, topScore] = ranked[0];
  const second = ranked[1]?.[1] ?? 0;

  if (topScore < 3) return { type: 'local', confidence: 'low', why: [], auto: true };
  return {
    type: top,
    confidence: topScore >= 5 && topScore - second >= 3 ? 'high' : 'medium',
    why: [...new Set(why)].slice(0, 3),
    auto: true,
  };
}

/**
 * Internal helpers, exported only so the test suite can reach them.
 * Kept under one namespace rather than exported individually, so the
 * package's public API stays just auditWebsite().
 */
export const __test__ = {
  v4Private, v6Private, hostIsPublic, urlAllowed, absolute, detectType,
  readCapped, get, insecureResources, runAudit,
};

export async function auditWebsite(input, typeOverride = '') {
  return runAudit(input, typeOverride, get);
}

/**
 * The audit itself. Every network request goes through `fetcher`, which is
 * always get() in production. The parity test passes a canned one instead, so
 * the same HTML can be scored offline here and by the PHP copy and compared.
 */
async function runAudit(input, typeOverride, fetcher) {
  let target = String(input || '').trim();
  if (!target) return { error: 'Give me a website address to look at.' };
  if (!/^https?:\/\//i.test(target)) target = 'https://' + target;

  const res = await fetcher(target);
  if (!res) return { error: "Couldn't reach that site. Check the address and try again." };
  if (res.status >= 400) {
    return { error: `The site answered with an error (HTTP ${res.status}). That alone is worth fixing.` };
  }

  const html = res.body;
  const base = res.url;
  const origin = new URL(base).origin;
  const htmlKb = Math.round(res.bytes / 1024);

  const cats = {
    speed: { label: 'Speed', weight: 25, max: 45, lost: 0, findings: [] },
    mobile: { label: 'Phone experience', weight: 20, max: 38, lost: 0, findings: [] },
    search: { label: 'Getting found', weight: 15, max: 50, lost: 0, findings: [] },
    contact: { label: 'Getting in touch', weight: 16, max: 50, lost: 0, findings: [] },
    copy: { label: 'How the writing reads', weight: 12, max: 25, lost: 0, findings: [] },
    design: { label: 'How current it looks', weight: 12, max: 20, lost: 0, findings: [] },
  };
  const add = (cat, level, cost, title, detail) => {
    cats[cat].findings.push({ level, title, detail, cost });
    cats[cat].lost += cost;
  };

  const visible = html
    .replace(/<(script|style|noscript|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const scriptSrcs = (html.match(/<script[^>]*src=/gi) || []).length;
  const isShell = visible.length < 600 && scriptSrcs > 0;

  // ---- What kind of site is this?
  const detected = detectType(html, visible);
  let siteType = detected.type;
  if (SITE_TYPES.includes(typeOverride)) {
    siteType = typeOverride;
    detected.auto = false;
  }
  if (siteType === 'portfolio') {
    cats.contact.weight = 8; cats.search.weight = 12; cats.design.weight = 18;
  } else if (siteType === 'ecommerce') {
    cats.speed.weight = 30; cats.contact.weight = 12; cats.search.weight = 18;
  } else if (siteType === 'saas') {
    cats.contact.weight = 10; cats.copy.weight = 16; cats.design.weight = 16;
  }

  // ---- Speed
  const assetUrls = [...html.matchAll(/<(?:script[^>]+src|link[^>]+href)=["']([^"']+\.(?:js|css)[^"']*)["']/gi)]
    .map((m) => absolute(base, m[1])).filter(Boolean);
  const assets = await weigh(assetUrls, 10, fetcher);
  const totalKb = htmlKb + assets.total;

  if (htmlKb > 700) {
    add('speed', 'bad', 12, `The HTML alone is ${htmlKb} KB`,
      'Before a single image or script, the page document itself is this big. That is usually page-builder bloat, and it delays everything that comes after.');
  } else if (htmlKb > 300) {
    add('speed', 'warn', 5, `Bulky HTML: ${htmlKb} KB`,
      'The document is heavier than it needs to be, which slows down first paint.');
  }

  if (totalKb > 2500) {
    add('speed', 'bad', 18, `This page downloads ${(totalKb / 1024).toFixed(1)} MB`,
      'That is the HTML plus its scripts and stylesheets. On a phone that is a long wait, and a lot of people will not stay for it.');
  } else if (totalKb > 1200) {
    add('speed', 'warn', 9, `This page downloads ${totalKb} KB`,
      'Heavier than it needs to be once scripts and stylesheets are counted.');
  } else if (htmlKb <= 300) {
    add('speed', 'good', 0, `Page weight is fine: ${totalKb} KB`,
      'HTML plus scripts and stylesheets. Nothing bloated.');
  }

  // An <img> inside a <picture> with a modern <source> is a fallback current
  // browsers never download. Measuring it reports a problem the visitor does
  // not actually have.
  const fallbackOnly = new Set();
  for (const m of html.matchAll(/<picture\b[^>]*>([\s\S]*?)<\/picture>/gi)) {
    if (/<source[^>]+type=["']image\/(webp|avif)/i.test(m[1])) {
      const fb = m[1].match(/<img[^>]+src=["']([^"']+)["']/i);
      if (fb) fallbackOnly.add(fb[1]);
    }
  }

  const imgUrls = [
    ...[...html.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]),
    ...[...html.matchAll(/<source[^>]+srcset=["']([^"', ]+)/gi)].map((m) => m[1]),
    ...[...html.matchAll(/url\((["']?)([^"')]+\.(?:jpg|jpeg|png|webp|avif))\1\)/gi)].map((m) => m[2]),
    ...[...html.matchAll(/(?:data-src|data-image|content)=["']([^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/gi)].map((m) => m[1]),
    ...[...html.matchAll(/https?:\/\/[^"'\s\\)]+\.(?:jpg|jpeg|png|webp|avif)/gi)].map((m) => m[0]),
  ].filter((u) => !fallbackOnly.has(u)).map((u) => absolute(base, u)).filter(Boolean);
  const imgs = await weigh(imgUrls, 8, fetcher);

  if (imgs.heaviest.kb > 800) {
    add('speed', 'bad', 12, `One image on this page is ${(imgs.heaviest.kb / 1024).toFixed(1)} MB`,
      'Oversized images are the most common reason a site feels slow on a phone. Resizing this is usually an hour of work.');
  } else if (imgs.heaviest.kb > 300) {
    add('speed', 'warn', 6, `Largest image is ${imgs.heaviest.kb} KB`,
      'Compressing your images would make this page noticeably faster.');
  } else if (imgs.heaviest.kb > 0) {
    add('speed', 'good', 0, 'Images are sized sensibly', `Largest one found was ${imgs.heaviest.kb} KB.`);
  }

  if (!res.headers.get('content-encoding')) {
    add('speed', 'warn', 5, "Text isn't compressed",
      'The server sends the page uncompressed. Turning on gzip or brotli usually cuts transfer size by two thirds and costs nothing.');
  }
  if (res.seconds > 3) {
    add('speed', 'bad', 10, `Slow server: ${res.seconds}s to first byte`,
      'The server took that long before sending anything at all. Visitors stare at a blank screen for that whole time.');
  } else if (res.seconds > 1.2) {
    add('speed', 'warn', 4, `Server took ${res.seconds}s to respond`, 'Not alarming, but faster hosting would help.');
  }

  // ---- Phone
  if (isShell) {
    add('mobile', 'bad', 18, 'The page is blank until JavaScript runs',
      'The HTML holds almost no readable text, so everything is drawn by JavaScript after loading. Search engines and AI tools often see an empty page, and anyone on a weak connection waits in front of nothing.');
  }
  if (!/<meta[^>]+name=["']viewport/i.test(html)) {
    add('mobile', 'bad', 14, 'Not built for phones',
      'There is no viewport tag, so this renders as a shrunk-down desktop site on mobile. Visitors have to pinch and zoom to read anything.');
  } else {
    add('mobile', 'good', 0, 'Adapts to phone screens', 'The viewport tag is set correctly.');
  }

  const imgTags = html.match(/<img[^>]*>/gi) || [];
  const noAlt = imgTags.filter((t) => !/\salt=/i.test(t)).length;
  if (imgTags.length && noAlt / imgTags.length > 0.5) {
    add('mobile', 'warn', 6, `${noAlt} of ${imgTags.length} images have no alt text`,
      'Alt text is what screen readers announce and what Google reads. Missing it hurts both accessibility and search.');
  }

  // ---- Search
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<[^>]+>/g, '').trim();
  const desc = (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i)?.[1] || '').trim();

  if (!title) {
    add('search', 'bad', 12, 'No page title', 'The title is the blue headline in Google results. Without one you are relying on Google to guess.');
  } else if (title.length < 15 || title.length > 65) {
    add('search', 'warn', 4, `Title is ${title.length} characters`, 'Google shows roughly 50 to 60. Yours will read oddly or get cut off.');
  } else {
    add('search', 'good', 0, 'Page title looks right', 'Reads well at the length Google displays.');
  }

  if (!desc) {
    add('search', 'bad', 8, 'No description for search results', "Google will pull a random sentence off the page instead of the pitch you'd choose.");
  } else if (desc.length < 50) {
    add('search', 'warn', 3, 'Description is very short', 'You have about 155 characters to sell the click. Use them.');
  } else {
    add('search', 'good', 0, 'Search description is set', 'Google has something written to show.');
  }

  if (!/<h1[\s>]/i.test(html)) {
    add('search', 'warn', 5, 'No main heading on the page', 'The H1 tells search engines what this page is about. Nothing here claims that role.');
  }
  if (!/application\/ld\+json/i.test(html)) {
    add('search', 'warn', 6, 'No structured data',
      'Schema markup is how you tell Google and AI search tools your hours, address, and what you sell. Without it you are harder to surface and easier to describe wrongly.');
  } else {
    add('search', 'good', 0, 'Structured data present', 'Google and AI tools can read what this business is.');
  }
  if (!/property=["']og:(title|image)/i.test(html)) {
    add('search', 'warn', 4, 'Links to this page look plain when shared',
      'With no Open Graph tags, sharing this on Facebook or in a text message shows a bare link instead of a title and picture.');
  }

  const robots = await fetcher(origin + '/robots.txt', { timeout: 6000, maxBytes: 20000 });
  let sitemapOk = !!(robots && robots.status === 200 && /sitemap/i.test(robots.body));
  if (!sitemapOk) {
    const sm = await fetcher(origin + '/sitemap.xml', { method: 'HEAD', timeout: 6000 });
    sitemapOk = !!(sm && sm.status === 200);
  }
  if (!sitemapOk) {
    add('search', 'warn', 4, 'No sitemap Google can find', 'A sitemap lists your pages so search engines index all of them rather than whatever they stumble on.');
  } else {
    add('search', 'good', 0, 'Sitemap is in place', 'Search engines have a map of the site.');
  }

  // ---- Contact
  const tel = (html.match(/href=["']tel:/gi) || []).length;
  if (isShell) {
    add('contact', 'warn', 5, "Couldn't check the phone link",
      "Because this page renders with JavaScript, an automated pass can't confirm whether tap-to-call exists.");
  } else if (!tel && siteType === 'portfolio') {
    add('contact', 'good', 0, 'No phone number, which is fine here',
      'On a personal site a public phone number mostly invites spam. Email and a form are the right channels.');
  } else if (!tel && siteType === 'saas') {
    add('contact', 'warn', 4, 'No phone number',
      'Optional for software, though buyers evaluating a paid tool often want to reach a human first.');
  } else if (!tel) {
    add('contact', 'bad', 14, 'Nobody can tap to call you',
      "There's no tap-to-call link on this page. On a phone, every extra step between someone and your number costs you calls.");
  } else {
    add('contact', 'good', 0, 'Tap-to-call works', `${tel} phone link${tel === 1 ? '' : 's'} found.`);
  }

  const hasEmail = /href=["']mailto:/i.test(html);
  const hasForm = /<form/i.test(html);
  if (!isShell && !hasEmail && !hasForm) {
    add('contact', 'bad', 10, 'No form and no email address', "Someone who'd rather not call has no way to reach you from this page.");
  } else if (hasForm) {
    add('contact', 'good', 0, "There's a contact form", "Visitors who won't call still have a way through.");
  }

  const hasAddress = /\b[A-Z]{2}\s*\d{5}\b/.test(html) ||
    /\d{2,6}\s+[A-Z][A-Za-z.' ]{2,30}\s+(St|Street|Ave|Avenue|Blvd|Rd|Road|Dr|Drive|Way|Ln|Hwy|Pkwy)\b/.test(html);
  if (!isShell && !hasAddress && !['portfolio', 'saas'].includes(siteType)) {
    add('contact', 'warn', 6, 'No address written on the page',
      "If your address only lives inside a map image, Google and AI tools can't read it. That matters for showing up in local searches.");
  }
  if (!res.secure) {
    add('contact', 'bad', 12, "The site isn't secure",
      "No HTTPS. Browsers mark the site 'Not secure' in the address bar, and visitors notice.");
  }

  // ---- Writing
  const words = visible.split(/\s+/).filter(Boolean).length;
  const vocabHits = AI_VOCAB.filter((w) => visible.toLowerCase().includes(w));
  const emDashes = (visible.match(/—/g) || []).length;
  const notJust = (visible.match(/\bnot (just|only)\b[^.]{0,60}\bbut\b/gi) || []).length;
  const emRate = words ? emDashes / (words / 100) : 0;
  const signals = vocabHits.length + (emRate > 1.2 ? 2 : 0) + (notJust ? 1 : 0);

  if (words < 80) {
    add('copy', 'warn', 4, 'Barely any words on the page',
      'There is almost nothing here for a visitor or a search engine to read. Copy is what convinces people, and there is not enough of it.');
  } else if (signals >= 4) {
    add('copy', 'bad', 10, 'This reads like it was written by AI',
      `Found ${vocabHits.length} stock marketing phrases${vocabHits.length ? ` (${vocabHits.slice(0, 3).join(', ')})` : ''}${emDashes > 2 ? `, plus ${emDashes} em dashes` : ''}. Buyers have started noticing this voice, and it makes a real business sound generic.`);
  } else if (signals >= 2) {
    add('copy', 'warn', 5, 'The writing leans generic',
      `A few stock marketing phrases showed up${vocabHits.length ? `: ${vocabHits.slice(0, 3).join(', ')}` : ''}. Swapping them for how you actually talk would set you apart from every competitor using the same words.`);
  } else {
    add('copy', 'good', 0, 'The writing sounds human', 'No stock AI-marketing vocabulary and no telltale punctuation patterns.');
  }

  if (words > 120) {
    const exclam = (visible.match(/!/g) || []).length;
    if (exclam > 6) {
      add('copy', 'warn', 3, `${exclam} exclamation marks`, 'Heavy exclamation reads as shouting rather than confidence.');
    }
    const ph = visible.match(/\b(lorem ipsum|dolor sit amet|your text here|insert text|coming soon)\b/i);
    if (ph) {
      add('copy', 'bad', 8, 'Placeholder text is still on the page', `Found "${ph[0].trim()}" in the live copy. Visitors see it too.`);
    }
  }

  // ---- Design age
  const dated = [];
  const oldTag = html.match(/<(center|font|marquee|blink)\b/i);
  if (oldTag) dated.push(`1990s tags like <${oldTag[1].toLowerCase()}>`);
  if (/\bbgcolor=|\bcellpadding=|\bcellspacing=/i.test(html)) dated.push('table-based layout attributes');
  if (/\.swf\b|application\/x-shockwave-flash/i.test(html)) dated.push('Flash, which no browser has run since 2020');
  if (/jquery[.-](1\.[0-9]|2\.[0-9])/i.test(html)) dated.push('a jQuery version over a decade old');
  if (/bootstrap[/-]?3/i.test(html)) dated.push('Bootstrap 3, retired in 2019');

  if (dated.length) {
    add('design', 'bad', 10, 'Built with techniques that are years out of date',
      `Found ${dated.slice(0, 2).join(' and ')}. Visitors read this as a business that stopped paying attention.`);
  }
  if (!/\.(webp|avif)\b/i.test(html) && !/<picture/i.test(html)) {
    add('design', 'warn', 4, 'Images use older formats',
      'No WebP or AVIF anywhere. Modern formats cut image size by roughly a third at the same quality, for free.');
  } else {
    add('design', 'good', 0, 'Modern image formats in use', 'WebP or AVIF is being served.');
  }
  if (!/loading=["']lazy/i.test(html) && imgTags.length > 6) {
    add('design', 'warn', 3, 'Every image loads at once',
      `With ${imgTags.length} images and no lazy loading, the browser downloads pictures nobody has scrolled to yet.`);
  }
  if (!dated.length && (/--[a-z-]+\s*:/.test(html) || /display\s*:\s*(flex|grid)/i.test(html))) {
    add('design', 'good', 0, 'Modern layout techniques', 'Built with current CSS rather than legacy workarounds.');
  }

  // ---- Things a browser notices that a page-level scan usually misses

  // Mixed content: an HTTPS page pulling assets over HTTP. Browsers block or
  // downgrade these, which is a common cause of "not secure" warnings on
  // sites whose owners believe SSL is sorted.
  if (res.secure) {
    const n = insecureResources(html).length;
    if (n) {
      add('contact', 'bad', 10, `${n} insecure resource${n === 1 ? '' : 's'} on a secure page`,
        'The page loads over HTTPS but pulls files over plain HTTP. Browsers block those or drop the padlock, so visitors can see a security warning on a site you believe is secure.');
    }
  }

  // Does the plain HTTP address reach HTTPS? Serving both splits search
  // authority and leaves visitors on the insecure copy.
  if (res.secure) {
    const host = new URL(base).hostname;
    const plain = await fetcher(`http://${host}/`, { method: 'HEAD', timeout: 8000 });
    if (plain && plain.status === 200 && !plain.secure) {
      add('search', 'warn', 5, 'The insecure address still works',
        `http://${host} loads without redirecting to the secure version. Google treats the two as separate sites, which splits your ranking between them.`);
    }
  }

  // Favicon
  let hasIcon = /<link[^>]+rel=["'][^"']*icon/i.test(html);
  if (!hasIcon) {
    const ico = await fetcher(origin + '/favicon.ico', { method: 'HEAD', timeout: 5000 });
    hasIcon = !!(ico && ico.status === 200);
  }
  if (!hasIcon) {
    add('design', 'warn', 4, 'No icon in the browser tab',
      'With no favicon the tab shows a blank page symbol. A small thing that reads as unfinished, and it takes minutes to fix.');
  }

  // Sample internal links
  const internal = [...new Set(
    [...html.matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)]
      .map((m) => m[1])
      .filter((h) => !/^(mailto:|tel:|javascript:|data:)/i.test(h))
      .map((h) => absolute(base, h))
      .filter((u) => {
        if (!u || u === base) return false;
        try { return new URL(u).hostname === new URL(base).hostname; } catch { return false; }
      })
  )].slice(0, 6);
  const linkResults = await Promise.all(
    internal.map((u) => fetcher(u, { method: 'HEAD', timeout: 6000 }).catch(() => null))
  );
  const broken = internal.filter((_, i) => linkResults[i] && linkResults[i].status >= 400);
  if (broken.length) {
    const first = (() => { try { return new URL(broken[0]).pathname; } catch { return broken[0]; } })();
    add('search', 'bad', 8, `${broken.length} link${broken.length === 1 ? '' : 's'} on this page ${broken.length === 1 ? 'is' : 'are'} broken`,
      `Following ${broken.length === 1 ? 'it' : 'them'} lands on an error page. First one: ${first}. Visitors who hit a dead link usually leave rather than hunt for the right page.`);
  } else if (internal.length) {
    add('search', 'good', 0, 'Links all work', `${internal.length} checked, none broken.`);
  }

  // Stylesheets in the head block first paint
  const headEnd = html.toLowerCase().indexOf('</head>');
  const headHtml = html.slice(0, headEnd > 0 ? headEnd : 4000);
  const blockingCss = (headHtml.match(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi) || [])
    .filter((t) => !/media=["']print|onload=/i.test(t)).length;
  if (blockingCss > 4) {
    add('speed', 'warn', 5, `${blockingCss} stylesheets load before anything appears`,
      'Each one has to download before the browser paints a single pixel. Combining them is one of the cheapest speed wins available.');
  }

  // ---- Checks that only make sense for this kind of site
  if (siteType === 'ecommerce') {
    if (!/"@type"\s*:\s*"(Product|Offer)"/i.test(html)) {
      add('search', 'bad', 8, 'Products have no structured data',
        'Without product schema, Google cannot show your price, availability or rating in results. Competitors who have it take up more of the page.');
    } else {
      add('search', 'good', 0, 'Product data is marked up', 'Google can show price and availability in search results.');
    }
  }
  if (siteType === 'saas') {
    if (!/\b(sign up|get started|start free|book a demo|request a demo|try it free)\b/i.test(visible)) {
      add('copy', 'bad', 8, 'No obvious next step', 'There is no clear sign-up or demo call to action. Interested visitors have nothing to click.');
    }
    if (!/\b(pricing|per month|\/mo\b|free plan)\b/i.test(visible)) {
      add('copy', 'warn', 4, 'Pricing is not mentioned', 'Buyers who cannot find pricing often assume it is expensive and leave rather than ask.');
    }
  }
  if (siteType === 'portfolio') {
    if (!/\b(work|project|case stud|portfolio|built|shipped)\b/i.test(visible)) {
      add('copy', 'bad', 8, 'No work shown', 'A portfolio without visible projects asks someone to take your word for it. Show what you built.');
    }
    if (!/github\.com|gitlab\.com|linkedin\.com|dribbble\.com|behance\.net/i.test(html)) {
      add('contact', 'warn', 4, 'No links to profiles elsewhere', 'Hiring managers look for GitHub or LinkedIn to verify what they are reading.');
    }
  }
  if (siteType === 'local' && !/\b(hours|open|closed|mon(day)?|appointment|walk[- ]in)\b/i.test(visible)) {
    add('contact', 'warn', 5, 'No opening hours on the page',
      'Hours are one of the most looked-for things on a local business site, and a common reason someone calls instead of just showing up.');
  }

  const hasAnalytics = /googletagmanager|google-analytics|gtag\(|fbq\(|plausible|fathom|posthog/i.test(html);
  // Reported, never scored. Missing analytics costs the owner visibility,
  // not customers, and this tool only scores what a visitor actually hits.
  if (!hasAnalytics && siteType !== 'portfolio') {
    add('search', 'good', 0, 'No analytics installed',
      'Worth adding, though it does not affect visitors. Without it there is no way to tell whether a change helped, so this is not counted against the score.');
  } else if (hasAnalytics) {
    add('search', 'good', 0, 'Traffic is being measured', "Analytics is installed, so the site's performance is visible.");
  }

  // ---- Score
  const order = { bad: 0, warn: 1, good: 2 };
  let score = 0;
  const totalWeight = Object.values(cats).reduce((sum, c) => sum + c.weight, 0);
  const categories = Object.entries(cats).map(([key, c]) => {
    const pct = Math.max(0, 100 - Math.min(100, (c.lost * 100) / Math.max(1, c.max)));
    // Weights shift by site type and don't always sum to 100, so divide by
    // the total. Otherwise a flawless portfolio tops out at 95 and a store can pass 100.
    score += (c.weight * pct) / totalWeight;
    // Each finding's cost inside its category, as points of the overall score, so a report can
    // say which fix is worth the most. A category cannot lose more than its maximum.
    c.findings = c.findings.map(({ cost, ...f }) => ({
      ...f,
      points: Math.round((Math.min(cost, c.max) / Math.max(1, c.max)) * c.weight * 100 / totalWeight),
    }));
    c.findings.sort((a, b) => order[a.level] - order[b.level]);
    return { key, label: c.label, pct: Math.round(pct), findings: c.findings };
  });

  const platform = PLATFORMS.find(([, re]) => re.test(html))?.[0] || 'Custom or hand-built';
  const badCount = categories.flatMap((c) => c.findings).filter((f) => f.level === 'bad').length;

  return {
    url: base,
    score: Math.round(score),
    headline: badCount === 0
      ? 'Nothing broken here. This is a well-built site.'
      : `${badCount} thing${badCount === 1 ? '' : 's'} on this page ${badCount === 1 ? 'is' : 'are'} costing you customers.`,
    platform,
    site_type: siteType,
    site_type_label: TYPE_LABELS[siteType],
    detected,
    page_kb: totalKb,
    html_kb: htmlKb,
    seconds: res.seconds,
    https: res.secure,
    analytics: hasAnalytics,
    js_rendered: isShell,
    preview: { title: [...title].slice(0, 200).join(''), description: [...desc].slice(0, 400).join('') },
    categories,
  };
}
