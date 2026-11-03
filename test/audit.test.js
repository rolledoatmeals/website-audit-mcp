/**
 * Tests for the pure parts of the audit: the SSRF guard, URL handling,
 * and site-type detection. Nothing here touches the network, so the
 * suite runs offline and fast.
 *
 * Uses node:test, built into Node 18+, so the package stays dependency-free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { __test__ } from '../audit.js';

const { v4Private, v6Private, urlAllowed, absolute, detectType } = __test__;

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
