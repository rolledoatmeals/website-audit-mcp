/**
 * Tests for the pure parts of the audit: the SSRF guard, URL handling,
 * site-type detection and the mixed-content rule, plus the download cap and
 * timeout. Nothing here leaves this machine, so the suite runs offline. The
 * cap and timeout tests talk to a throwaway server on 127.0.0.1.
 *
 * Uses node:test, built into Node 18+, so the package stays dependency-free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { __test__ } from '../audit.js';

const { v4Private, v6Private, urlAllowed, absolute, detectType, readCapped, get, insecureResources } = __test__;

test('v4Private blocks the ranges that can reach a private network', () => {
  for (const ip of [
    '10.0.0.1',        // RFC1918
    '172.16.5.4',      // RFC1918
    '192.168.1.1',     // RFC1918
    '127.0.0.1',       // loopback
    '169.254.169.254', // link-local: the cloud metadata endpoint
    '100.64.0.1',      // carrier-grade NAT
    '0.0.0.0',
  ]) {
    assert.equal(v4Private(ip), true, `${ip} should be treated as private`);
  }
});

test('v4Private allows ordinary public addresses', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1']) {
    assert.equal(v4Private(ip), false, `${ip} should be treated as public`);
  }
});

test('v4Private fails closed on anything it cannot parse', () => {
  // A malformed address is treated as private. Guessing wrong in the other
  // direction would turn the auditor into an open proxy.
  for (const bad of ['', 'not-an-ip', '10.0.0', '999.1.1.1', '1.2.3.4.5']) {
    assert.equal(v4Private(bad), true, `${bad} should fail closed`);
  }
});

test('v6Private blocks loopback, link-local, unique-local and mapped IPv4', () => {
  for (const ip of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1']) {
    assert.equal(v6Private(ip), true, `${ip} should be treated as private`);
  }
  assert.equal(v6Private('2606:4700:4700::1111'), false);
});

test('urlAllowed rejects protocols that are not http or https', async () => {
  for (const u of ['file:///etc/passwd', 'ftp://example.com', 'gopher://example.com', 'javascript:alert(1)']) {
    assert.equal(await urlAllowed(u), false, `${u} should be refused`);
  }
});

test('urlAllowed rejects ports other than 80 and 443', async () => {
  // Non-standard ports are how an SSRF probe reaches internal services.
  assert.equal(await urlAllowed('http://example.com:22'), false);
  assert.equal(await urlAllowed('http://example.com:6379'), false);
});

test('urlAllowed rejects hostnames that resolve inside the network', async () => {
  for (const u of ['http://localhost', 'http://printer.local', 'http://db.internal', 'http://127.0.0.1']) {
    assert.equal(await urlAllowed(u), false, `${u} should be refused`);
  }
});

test('urlAllowed rejects input that is not a URL at all', async () => {
  assert.equal(await urlAllowed('this is not a url'), false);
  assert.equal(await urlAllowed(''), false);
});

test('absolute resolves relative links and drops data URIs', () => {
  assert.equal(absolute('https://example.com/a/b', 'c.png'), 'https://example.com/a/c.png');
  assert.equal(absolute('https://example.com/a/b', '/c.png'), 'https://example.com/c.png');
  assert.equal(absolute('https://example.com', 'https://cdn.example.net/x.js'), 'https://cdn.example.net/x.js');
  // A data URI is already inline: there is nothing to fetch and weigh.
  assert.equal(absolute('https://example.com', 'data:image/png;base64,iVBOR'), null);
  assert.equal(absolute('https://example.com', ''), null);
});

test('detectType reads an ecommerce site from product schema', () => {
  const html = '<script type="application/ld+json">{"@type":"Product"}</script>';
  const r = detectType(html, 'Add to cart Buy now $49.99');
  assert.equal(r.type, 'ecommerce');
});

test('detectType reads a local business from a phone number and address', () => {
  const html = '<a href="tel:+18135551234">Call</a><p>Tampa, FL 33602</p>';
  const visible = 'Hours Monday - Friday. Book an appointment. Proudly serving Tampa.';
  const r = detectType(html, visible);
  assert.equal(r.type, 'local');
});

test('detectType reads SaaS from trial and subscription wording', () => {
  const html = '<a href="/login">Log in</a>';
  const visible = 'Start your free trial. No credit card required. Pricing plans billed annually per user.';
  const r = detectType(html, visible);
  assert.equal(r.type, 'saas');
});

test('detectType falls back to local when nothing scores', () => {
  // Deliberate: the local checks are the strictest, so an unknown site is
  // held to the highest standard rather than let off.
  const r = detectType('<html></html>', 'hello world');
  assert.equal(r.type, 'local');
  assert.equal(r.confidence, 'low');
  assert.deepEqual(r.why, []);
});

test('detectType reports why it decided, capped at three reasons', () => {
  const html = '<script>{"@type":"Product"}</script><a href="/cart/add">x</a>';
  const r = detectType(html, 'Add to cart. Proceed to checkout. $19.99 buy now.');
  assert.ok(r.why.length > 0 && r.why.length <= 3);
});

// ---- Mixed content

test('insecureResources ignores ordinary links to http:// sites', () => {
  // A link out to an old site is not something the page loads. Counting it
  // used to cost any site with one such link 10 points.
  const html = `
    <a href="http://old-supplier.example/">Supplier</a>
    <a class="btn" href="http://forum.example/t/1">Forum</a>
    <link rel="canonical" href="http://example.com/">
    <link rel="alternate" hreflang="es" href="http://example.com/es/">
    <svg xmlns="http://www.w3.org/2000/svg"></svg>
    <img data-src="http://lazy.example/a.png" src="/a.png">
    <form action="http://example.com/send"></form>`;
  assert.deepEqual(insecureResources(html), []);
});

test('insecureResources counts files the page actually loads over http', () => {
  const html = `
    <script async src="http://cdn.example/a.js"></script>
    <img alt="x" src="http://img.example/a.png">
    <iframe src="http://embed.example/map"></iframe>
    <video src="http://media.example/a.mp4"></video>
    <audio src="http://media.example/a.mp3"></audio>
    <source src="http://media.example/b.mp4">
    <embed src="http://media.example/c.swf">
    <link rel="stylesheet" href="http://cdn.example/a.css">
    <link href="http://cdn.example/favicon.ico" rel="shortcut icon">
    <link rel="preload" as="font" href="http://cdn.example/a.woff2">
    <img src="/ok.png" srcset="http://img.example/a-2x.png 2x, https://img.example/a-3x.png 3x">`;
  assert.deepEqual(insecureResources(html).sort(), [
    'http://cdn.example/a.css',
    'http://cdn.example/a.js',
    'http://cdn.example/a.woff2',
    'http://cdn.example/favicon.ico',
    'http://embed.example/map',
    'http://img.example/a-2x.png',
    'http://img.example/a.png',
    'http://media.example/a.mp3',
    'http://media.example/a.mp4',
    'http://media.example/b.mp4',
    'http://media.example/c.swf',
  ]);
});

test('insecureResources counts a repeated file once and leaves https alone', () => {
  const html = `
    <img src="http://img.example/a.png"><img src="http://img.example/a.png">
    <img src="https://img.example/b.png"><script src="//cdn.example/c.js"></script>`;
  assert.deepEqual(insecureResources(html), ['http://img.example/a.png']);
});

// ---- Download cap and timeout
//
// get() refuses 127.0.0.1, which is the point of it, so these tests cannot go
// through the front door. Two seams are used instead, and neither is reachable
// from auditWebsite() or the MCP tool:
//   - readCapped(res, maxBytes) takes any Response, so the cap can be tested
//     with no server at all.
//   - get() takes the address check as a third argument, defaulting to
//     urlAllowed. Only these tests pass one, and theirs allows 127.0.0.1 only.

const loopbackOnly = async (u) => new URL(u).hostname === '127.0.0.1';

/** Start a server on a random local port and hand back its address. */
async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('readCapped stops at the cap and cancels the rest', async () => {
  let pulls = 0;
  let cancelled = false;
  // An endless body. Reading all of it, as the old code did, never finishes.
  const stream = new ReadableStream({
    pull(c) { pulls++; c.enqueue(new Uint8Array(1000).fill(97)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const r = await readCapped(new Response(stream), 2500);
  assert.equal(r.bytes, 2500);
  assert.equal(r.buf.byteLength, 2500);
  assert.equal(r.truncated, true);
  assert.equal(cancelled, true, 'the stream should be cancelled, not left running');
  assert.ok(pulls <= 4, `read ${pulls} chunks for a 2500 byte cap`);
});

test('readCapped returns a short body whole', async () => {
  const r = await readCapped(new Response('hello'), 2500);
  assert.equal(new TextDecoder().decode(r.buf), 'hello');
  assert.equal(r.bytes, 5);
  assert.equal(r.truncated, false);
});

test('get stops downloading once the cap is reached', async (t) => {
  let sent = 0;
  let closedEarly = false;
  const base = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    // Keeps sending until the client hangs up.
    const tick = setInterval(() => { sent += 65536; res.write(Buffer.alloc(65536, 'a')); }, 2);
    res.on('close', () => { closedEarly = true; clearInterval(tick); });
  });
  const r = await get(base + '/', { maxBytes: 100_000, timeout: 5000 }, loopbackOnly);
  assert.ok(r, 'a capped download is still a successful one');
  assert.equal(r.status, 200);
  assert.equal(r.bytes, 100_000);
  assert.equal(r.body.length, 100_000);
  assert.equal(r.truncated, true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(closedEarly, true, 'the connection should be dropped at the cap');
  assert.ok(sent < 20_000_000, `server sent ${sent} bytes for a 100 KB cap`);
});

test('get gives up on a server that sends headers and then drips the body', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const tick = setInterval(() => res.write('a'), 20);
    res.on('close', () => clearInterval(tick));
  });
  const started = Date.now();
  const r = await get(base + '/', { timeout: 300 }, loopbackOnly);
  const took = Date.now() - started;
  assert.equal(r, null);
  assert.ok(took < 2000, `took ${took} ms against a 300 ms deadline`);
});

test('get returns null, rather than throwing, when the body breaks off', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-length': '5000' });
    res.write('only the start');
    setTimeout(() => res.destroy(), 20);
  });
  assert.equal(await get(base + '/', { timeout: 2000 }, loopbackOnly), null);
});

test('get reads an ordinary page in full', async (t) => {
  const base = await serve(t, (req, res) => res.end('<h1>hi</h1>'));
  const r = await get(base + '/', {}, loopbackOnly);
  assert.equal(r.body, '<h1>hi</h1>');
  assert.equal(r.bytes, 11);
  assert.equal(r.truncated, false);
});

test('get still revalidates every redirect hop', async (t) => {
  let hits = 0;
  const target = await serve(t, (req, res) => { hits++; res.end('secret'); });
  const base = await serve(t, (req, res) => {
    res.writeHead(302, { location: target + '/' });
    res.end();
  });
  // Allow only the first server. The redirect target must be refused.
  const firstOnly = async (u) => u.startsWith(base);
  assert.equal(await get(base + '/', {}, firstOnly), null);
  assert.equal(hits, 0, 'the refused hop must never be requested');
});

test('get refuses a local address unless a test says otherwise', async (t) => {
  let hits = 0;
  const base = await serve(t, (req, res) => { hits++; res.end('x'); });
  // No third argument: this is the path every real audit takes.
  assert.equal(await get(base + '/'), null);
  assert.equal(await get('http://127.0.0.1/'), null);
  assert.equal(hits, 0);
});
