#!/usr/bin/env node
/**
 * Website Audit MCP server.
 *
 * Gives an AI assistant one tool: audit a public website and report what
 * is costing the owner customers. Speaks MCP over stdio, so it works in
 * Claude Code, Claude Desktop, Cursor, or anything else that speaks the
 * protocol.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createRequire } from 'node:module';
import { auditWebsite, SITE_TYPES } from './audit.js';

// The version lives in package.json and nowhere else, so a release cannot
// ship with the server announcing the previous number.
const { version } = createRequire(import.meta.url)('./package.json');

const server = new McpServer({
  name: 'website-audit',
  version,
});

const MARK = { bad: '✗', warn: '!', good: '✓' };

function asText(r) {
  if (r.error) return r.error;

  const lines = [
    `Website audit: ${r.url}`,
    `Score: ${r.score}/100 — ${r.headline}`,
    '',
    `Type: ${r.site_type_label}${r.detected?.auto === false ? ' (you specified this)' : r.detected?.why?.length ? ` — detected from ${r.detected.why[0]}` : ''}`,
    `Platform: ${r.platform}`,
    `Page weight: ${r.page_kb} KB (${r.html_kb} KB of that is HTML)`,
    `Server response: ${r.seconds}s`,
    `HTTPS: ${r.https ? 'yes' : 'no'}   Analytics: ${r.analytics ? 'yes' : 'no'}`,
  ];
  if (r.js_rendered) {
    lines.push('Note: this page renders with JavaScript, so some checks are limited.');
  }
  lines.push('');

  for (const c of r.categories) {
    lines.push(`${c.label} — ${c.pct}%`);
    for (const f of c.findings) {
      lines.push(`  ${MARK[f.level]} ${f.title}`);
      lines.push(`      ${f.detail}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

server.registerTool(
  'audit_website',
  {
    title: 'Audit a website',
    description:
      'Audit any public website and report what is costing its owner customers. ' +
      'Checks page speed and weight, whether it works on a phone, whether search ' +
      'engines can read it, whether a visitor can actually get in touch, whether ' +
      'the copy reads like AI wrote it, and whether the build looks dated. ' +
      'Returns a 0-100 score with findings grouped by category.',
    inputSchema: {
      url: z
        .string()
        .min(3)
        .max(300)
        .describe('The website address to audit, for example "example.com" or "https://example.com".'),
      type: z
        .enum(SITE_TYPES)
        .optional()
        .describe(
          'What kind of site this is, which changes what counts as a problem. ' +
          'Omit it and the type is worked out from the page. A missing phone number ' +
          'is a serious finding for a local business and a non-issue for a portfolio.'
        ),
    },
  },
  async ({ url, type }) => {
    const result = await auditWebsite(url, type ?? '');
    return {
      content: [{ type: 'text', text: asText(result) }],
      structuredContent: result.error ? undefined : result,
      isError: Boolean(result.error),
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
