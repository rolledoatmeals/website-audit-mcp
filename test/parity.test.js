/**
 * Parity check between the two copies of the audit engine.
 *
 * The rules live twice: here in audit.js, and in a PHP port that serves the
 * web version of the tool. Nothing forces the two to agree, so this runs both
 * on the same HTML fixtures with the same canned network and fails when the
 * score or any finding differs.
 *
 * Fully offline. Every "request" either engine makes is answered by the
 * canned fetcher below (and its twin in parity/run.php).
 *
 * The PHP engine lives in a different repository. Point AUDIT_PHP_ENGINE at
 * its lib/audit.php, or keep the two repositories side by side. Without PHP
 * or without that file the check is skipped, not failed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { __test__ } from '../audit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures');
const runner = path.join(here, 'parity', 'run.php');
const phpEngine = process.env.AUDIT_PHP_ENGINE ||
  path.resolve(here, '..', '..', 'Personal-Site', 'lib', 'audit.php');

const PAGE = 'https://fixture.test/';

/** Must stay identical to the $fetch closure in parity/run.php. */
function cannedFetcher(html) {
  return async (url, { method = 'GET' } = {}) => {
    const head = method === 'HEAD';
    const reply = (status, body = '', headers = {}, finalUrl = url) => ({
      url: finalUrl,
      status,
      headers: new Headers(headers),
      body: head ? '' : body,
      bytes: head ? Number(headers['content-length'] || 0) : Buffer.byteLength(body),
      seconds: 0.2,
      secure: finalUrl.startsWith('https:'),
    });
    const pathname = new URL(url).pathname;

    if (url === PAGE) return reply(200, html, { 'content-encoding': 'gzip' });
    // The plain-HTTP address redirects to the secure one, as a healthy site does.
    if (url === 'http://fixture.test/') return reply(200, '', {}, PAGE);
    if (pathname === '/robots.txt') return reply(200, 'User-agent: *\nSitemap: https://fixture.test/sitemap.xml\n');
    if (pathname.endsWith('/missing')) return reply(404);
    // Every other file exists and weighs 20 KB.
    return reply(200, '', { 'content-length': '20480' });
  };
}

/**
 * Places where the two engines are known to say the same thing in different
 * words. Each entry rewrites the PHP wording to the Node wording before the
 * comparison, so these stay visible here instead of being quietly ignored,
 * and anything not on this list still fails the test.
 *
 * Do not add an entry to make a failure go away without deciding which
 * engine is right. Delete an entry once the two files agree.
 */
const KNOWN_WORDING = [
  ["There's no viewport tag", 'There is no viewport tag'],
  ["Without one you're relying on Google", 'Without one you are relying on Google'],
  ["Without it you're harder to surface", 'Without it you are harder to surface'],
  // PHP follows a linked contact page looking for a form. Node does not.
  ['no way to reach you from this page, and no linked contact page with one was found.',
    'no way to reach you from this page.'],
  ['One thing on this page is costing you customers.', '1 thing on this page is costing you customers.'],
];

function phpAvailable() {
  try {
    execFileSync('php', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const skip = !phpAvailable()
  ? 'php is not installed'
  : !existsSync(phpEngine)
    ? `PHP engine not found at ${phpEngine} (set AUDIT_PHP_ENGINE)`
    : false;

const fixtures = readdirSync(fixtureDir).filter((f) => f.endsWith('.html')).sort();
const wordingUsed = new Set();

for (const name of fixtures) {
  test(`parity: Node and PHP agree on ${name}`, { skip }, async () => {
    const file = path.join(fixtureDir, name);
    const node = await __test__.runAudit(PAGE, '', cannedFetcher(readFileSync(file, 'utf8')));

    let phpJson = execFileSync('php', [runner, phpEngine, file], { encoding: 'utf8' });
    for (const [phpWords, nodeWords] of KNOWN_WORDING) {
      if (phpJson.includes(phpWords)) {
        wordingUsed.add(phpWords);
        phpJson = phpJson.split(phpWords).join(nodeWords);
      }
    }
    const php = JSON.parse(phpJson);

    assert.equal(php.score, node.score, 'scores differ');
    // Round-trip through JSON so both sides are plain data.
    assert.deepEqual(php, JSON.parse(JSON.stringify(node)));
  });
}

test('parity: every known wording difference still exists', { skip }, () => {
  // Runs after the fixtures above. An entry nothing used means the engines
  // now agree there (or no fixture reaches it), and the entry should go.
  const stale = KNOWN_WORDING.map(([phpWords]) => phpWords).filter((w) => !wordingUsed.has(w));
  assert.deepEqual(stale, []);
});

test('fixtures: outbound http links alone are not mixed content', async () => {
  const html = readFileSync(path.join(fixtureDir, 'outbound-http-links.html'), 'utf8');
  const r = await __test__.runAudit(PAGE, '', cannedFetcher(html));
  const titles = r.categories.flatMap((c) => c.findings.map((f) => f.title));
  assert.ok(!titles.some((t) => /insecure resource/.test(t)), titles.join(' | '));
  assert.equal(r.score, 100);
});

test('fixtures: real mixed content is counted once per file', async () => {
  const html = readFileSync(path.join(fixtureDir, 'mixed-content.html'), 'utf8');
  const r = await __test__.runAudit(PAGE, '', cannedFetcher(html));
  const titles = r.categories.flatMap((c) => c.findings.map((f) => f.title));
  // Stylesheet, script, one photo used twice, one srcset candidate. The
  // outbound <a href="http://..."> on the same page is not among them.
  assert.ok(titles.includes('4 insecure resources on a secure page'), titles.join(' | '));
});
