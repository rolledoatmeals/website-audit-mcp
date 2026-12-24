# Design decisions

Why this tool works the way it does. Written so that someone reading the code
later, including me, does not have to re-derive the reasoning.

## Refusing private networks

An auditor that fetches whatever URL it is handed is an open proxy. Point it at
`http://169.254.169.254` and it will happily read cloud metadata back to whoever
asked. So every URL goes through `urlAllowed()` before any request is made.

Three layers:

1. **Protocol and port.** Only `http:` and `https:`, only ports 80 and 443.
   Non-standard ports are how a probe reaches an internal service like Redis
   on 6379 or SSH on 22.
2. **Hostname.** `localhost`, `.local` and `.internal` are refused by name
   before DNS is consulted at all.
3. **Resolved address.** The hostname is resolved and *every* returned address
   is checked. A host with one public and one private address is refused. The
   blocked ranges include RFC1918, loopback, link-local (`169.254/16`, which
   covers the cloud metadata endpoint), carrier-grade NAT (`100.64/10`), and
   for IPv6 the loopback, link-local, unique-local and IPv4-mapped forms.
   IPv4-mapped matters: `::ffff:127.0.0.1` is loopback wearing a hat.

**`v4Private()` fails closed.** Anything it cannot parse is reported as private.
Guessing wrong in the permissive direction turns the tool into an open proxy;
guessing wrong in the restrictive direction just declines to audit something.
The asymmetry is the whole point, and there is a test pinning it.

**Redirects are revalidated per hop.** Checking only the URL the user supplied
is not enough, because a public host can redirect to a private one. `get()`
follows redirects itself and re-runs the guard on each hop rather than letting
`fetch` follow them silently.

## Auditing as a phone, not as a browser

The user agent is mobile Safari, and the page is fetched the way a phone would
fetch it. Most visitors to the sites this tool is aimed at arrive on a phone,
and a page that is fine on a desktop connection can still be unusable on one.

## Not counting bytes the visitor never downloads

An `<img>` inside a `<picture>` that also offers a modern `<source>` is a
fallback. Current browsers download the `<source>` and ignore the fallback.
Counting the fallback reports a weight problem the visitor does not actually
have. The tool exists to find real problems, so it skips them.

## Analytics is reported but never scored

A missing analytics tag costs the owner visibility into their own traffic. It
does not cost them a customer. The score only reflects what a visitor actually
experiences, so analytics appears in the report as information and contributes
nothing to the number. This was a deliberate reversal: an earlier version
penalized it, and the commit `f048d61` undoes that.

## Site type changes what counts as a problem

The same finding means different things depending on the site. A missing phone
number is close to fatal for a body shop and irrelevant for a portfolio. So
`detectType()` works out what kind of site it is from schema markup, platform
fingerprints, and page wording, and the checks adapt.

When nothing scores above the threshold, the type defaults to `local` with low
confidence. That is deliberate: the local checks are the strictest, so an
unidentifiable site is held to the highest standard rather than let off.

The detector reports *why* it decided, capped at three reasons, so a surprising
classification can be argued with rather than just accepted.

## Limits

Requests cap at 3 MB and time out at 12 seconds, and only a sample of internal
links and assets is weighed. The tool is meant to return a useful answer in the
time a person will wait, not a perfect one eventually.

Both limits are enforced while the body is being read. The body is read as a
stream and the connection is dropped once the cap is reached, so a huge file
costs 3 MB of download and no more. The deadline runs from the start of each
request until its body is finished (each redirect hop gets its own), so a
server that sends headers quickly and then drips the body cannot hold an audit
open. A page cut off at the cap is audited on the part that arrived.

## Mixed content means files the page loads

An HTTPS page is only marked down for `http://` addresses it actually
downloads: `src` on scripts, images, iframes, media and embeds, `srcset`
candidates, and `<link>` tags whose `rel` is a stylesheet, icon, preload or
manifest. An ordinary `<a href="http://...">` to someone else's old site is a
link, not a resource. Browsers do not warn about it, and an earlier version
that counted it took 10 points off sites with nothing wrong.

## Two copies of the rules, checked against each other

The same rules also exist as a PHP port behind the web version, because that
host runs PHP and has no Node. `test/parity.test.js` runs both engines on the
HTML files in `test/fixtures/` with an identical canned network and fails if a
score or finding differs. Known wording differences are listed in that file by
name, so they stay visible. The check is skipped when PHP or the PHP file is
not present.

## Internals exported under `__test__`

The pure helpers are exported as a single `__test__` object rather than
individually, so the package's public API stays one function, `auditWebsite()`,
plus the `SITE_TYPES` list it accepts, while the test suite can still reach the
parts worth testing.

Two of those internals take an extra argument that only tests pass: `get()`
takes the address check (so the cap and timeout can be tested against a local
server), and `runAudit()` takes the fetcher (so the parity check can run
offline). `auditWebsite()` passes neither through, so nothing a caller or the
MCP tool sends can replace the address check.

## What the tests cover, and what they do not

`test/audit.test.js` uses `node:test`, built into Node 18+, so the package stays
dependency-free. It covers the SSRF guard, URL handling and type detection,
all of which are pure and run offline.

Writing them found a real bug: `v4Private()` returned `false` for an address
with out-of-range octets such as `999.1.1.1`, because `999 << 24` wraps silently.
It was unreachable in practice, since `net.isIP()` rejects that string first and
the DNS path refuses it, but the function did not fail closed the way its own
contract claimed. Octet range validation was added.

Not covered: the fetch path, scoring, and report formatting. Those need either
network access or a fixture server, and are the obvious next thing to add.

## Why an MCP server

The audit is useful at the moment someone is already discussing a site, not as
a separate destination they have to remember to visit. MCP puts it inside the
tool the conversation is already happening in: Claude Code, Claude Desktop,
Cursor, or anything else that speaks the protocol. `audit therecoveryoasis.com`
in the middle of a chat, and the findings are in context for whatever comes next.

A CLI would need the person to already be in a terminal and already know the
tool exists. A hosted web app would need hosting, a domain, uptime, and a reason
for anyone to go there. The MCP server is one stdio process with no
infrastructure behind it, installable with a single `npx` command.

## How the score is weighted

Six categories, weighted to 100 for a local business, which is the default:

| Category | Weight |
|---|---|
| Speed | 25 |
| Phone experience | 20 |
| Getting in touch | 16 |
| Getting found | 15 |
| How the writing reads | 12 |
| How current it looks | 12 |

Speed and phone experience carry the most because they affect every visitor on
every page, before anything else has a chance to matter.

The weights then shift with the site type, which is the whole reason the type is
detected at all:

- **Portfolio** drops contact to 8 and search to 12, raises design to 18. A
  portfolio is judged on how it looks; nobody is calling it.
- **Ecommerce** raises speed to 30 and search to 18. Slow storefronts lose carts,
  and products nobody can find do not sell.
- **SaaS** raises copy to 16 and design to 16, drops contact to 10. The pitch and
  the polish are the product surface.

Within a category, each finding subtracts from a fixed `max` and the category
scores as a percentage of what survived, so one catastrophic finding cannot drag
the total below zero and a long list of small ones still adds up.

---

## Weakest parts, as of this writing

An honest read of where this tool is thin. None of it is measured against a
benchmark; it is what stands out on a careful pass through the code.

1. **Everything is regex over raw HTML.** `detectType`, the platform
   fingerprints, the AI-vocabulary scan and the asset extraction all pattern
   match on markup. It is fast and has no dependencies, but it will misread
   anything unusual, and a JavaScript-rendered page defeats most of it. The code
   knows this and says so (`js_rendered`), which is better than pretending
   otherwise, but it is still the ceiling on accuracy.
2. **The thresholds are unvalidated.** Scoring weights, the `max` per category,
   and the type-detection cutoffs are all judgment calls with no measurement
   behind them. Two sites scoring 60 and 75 have not been shown to differ in any
   way a visitor would notice.
3. **No test coverage below the pure helpers.** The fetch path, scoring, and
   report formatting are untested, because each needs network access or a
   fixture server. That is the obvious next piece of work.
4. **The AI-vocabulary check is the softest signal in the tool** and the one
   most likely to produce a finding the owner disagrees with.
