---
name: website-audit
description: Audits any public website and reports, in plain English, what is costing its owner customers — speed, phone experience, search visibility, whether a visitor can get in touch, and whether the copy reads like a machine wrote it. Use it when someone asks why a site is not converting, wants a site reviewed before quoting or buying, or wants to compare a site against a competitor.
when_to_use: |
  - Someone asks you to audit, review, grade, or "look at" a website
  - Someone asks why their site is slow, not ranking, or not getting calls or enquiries
  - Preparing for a sales call, proposal, or quote and you want evidence about the prospect's site
  - Checking a site after a redesign, migration, or launch
  - Comparing two sites, for example a business against a competitor
argument-hint: a website address, for example yourbusiness.com
---

# Website audit

Runs a real audit of a public web page and turns the result into something the
owner of that site can act on. It is not an opinion about the design: every
finding comes from something measured on the page.

## What it needs

This skill drives the `website-audit` MCP server, which exposes one tool:

`audit_website(url, type?)`

- `url` — the address to audit, such as `example.com` or `https://example.com`
- `type` — optional, one of `local`, `ecommerce`, `portfolio`, `saas`. It changes
  what counts as a problem: a missing phone number is serious for a local
  business and irrelevant for a portfolio. Leave it out and the type is worked
  out from the page itself.

If the tool is not available, the server is not installed. Tell the user to run:

```bash
claude mcp add website-audit -- npx -y github:rolledoatmeals/website-audit-mcp
```

Any MCP-speaking client works; the equivalent config is `command: npx`,
`args: ["-y", "github:rolledoatmeals/website-audit-mcp"]`. Node 18+ required.

**What it does on the network:** it resolves the address, fetches that public
page the way a phone browser would (following redirects), and makes one plain
`http://` HEAD request to the same host to check whether it redirects to the
secure version. Those requests go to the audited host and nowhere else. It signs
in to nothing, sends no data to any third party, and stores nothing. Addresses
that resolve to private or internal ranges are refused.

## How to run it

1. Take the address from the user. If they gave a bare domain, pass it as-is.
2. Call `audit_website`. Pass `type` only when the user has told you what kind of
   site it is, or when the auto-detected type in the result is clearly wrong and
   they want it re-scored.
3. Read the result before summarising it. It returns a 0–100 score, a headline, a
   page-weight and response-time reading, and findings grouped into six
   categories: Speed, Phone experience, Getting found, Getting in touch, How the
   writing reads, How current it looks.

## How to report it back

Lead with what is costing them customers, not with the score. The score is a
summary; the findings are the product.

- Open with the single most expensive problem in one sentence a non-technical
  owner understands. "Nobody can tap to call you from a phone" beats "missing
  tel: protocol handler."
- Group the rest by category, worst first. Keep each finding's own wording; it is
  already written for the site's owner.
- Say what to do about the top two or three. If a 3 MB image is the problem, the
  fix is resizing that image, not "optimise assets."
- Do not pad the report with things the audit did not check. If they ask about
  something outside the six categories, say it was not measured.

For what each category covers and how to read a low score in one of them, see
[references/reading-a-report.md](references/reading-a-report.md).

## Limits worth stating out loud

- It audits **one page** — whatever is at the address given. A site's home page
  passing says nothing about its checkout.
- Pages that build themselves with JavaScript return less to read. The result
  flags this, and the search and copy findings are weaker when it happens.
- It measures what a visitor's browser receives. It is not a crawl, a rank
  tracker, or a security scan, and it cannot see anything behind a login.
