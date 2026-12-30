// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The Markdown an agent reads when it adds `.md` to a docs URL (app/llms.mdx) and in llms-full.txt,
 * made correct where the processed MDX text is not.
 *
 * Two defects this repairs, both found by an agent following the pages (2026-12-30):
 *
 *   1. Links. Pages link with site paths (`/agents/cli`), which the HTML site prefixes with its
 *      `/docs` base path. The processed text is not rewritten, so an agent that followed a link left
 *      the docs and landed on a 404 or the console's sign-in page. Every root-relative Markdown link
 *      outside a code fence now carries the base path.
 *   2. The limits tables. reference/limits.mdx builds two tables with JSX that maps over
 *      generated/abuse-limits.json, and the processed text keeps that JSX as source. Each such table
 *      is replaced with the same rows as a Markdown table, rendered from the same JSON and the same
 *      labels the page uses (this module), so the two cannot differ.
 *
 * Pure, with no imports: apps/console/tests/lib/ai/agent-discovery/docs-markdown.test.ts loads it
 * by path, the way it loads app/llms.txt/render-index.ts.
 */

/** The docs site's base path (next.config.mjs `basePath`). */
const BASE_PATH = '/docs';

/** What each counting window means, in the words the limits page shows. */
export const windowLabel: Record<string, string> = {
  'utc-day': 'One UTC day. Resets at 00:00 UTC.',
  'trailing-24h': 'The last 24 hours, rolling.',
  'trailing-30d': 'The last 30 days, rolling.',
  lifetime: 'Never resets.',
  'per-item': 'Each repository.',
};

/** Who a ceiling is counted for. */
export const scopeLabel: Record<string, string> = {
  network: 'Each network',
  person: 'Each person',
  account: 'Each account',
  organization: 'Each organization',
  platform: 'All free organizations together',
};

/** Which plans a ceiling applies to. */
export const appliesToLabel: Record<string, string> = {
  free: 'Hobby and unpaid trials',
  all: 'Every plan',
};

/** The product surface a ceiling guards. */
export const surfaceLabel: Record<string, string> = {
  'sign-up': 'Sign-up',
  trial: 'Pro trial',
  ai: 'AI',
  jobs: 'Provisioning jobs',
  scans: 'Repository scans',
  organizations: 'Organizations',
};

/** `10 accounts`, `1 account`: a ceiling with its unit, singular for one. */
export function amount(value: number, unit: string): string {
  return `${value.toLocaleString('en-US')} ${value === 1 ? unit.replace(/s$/, '') : unit}`;
}

/** One ceiling, as generated/abuse-limits.json holds it. */
export interface AbuseLimit {
  key: string;
  surface: string;
  default: number;
  unit: string;
  window: string;
  scope: string;
  appliesTo: string;
  env: string;
  description: string;
  whenReached: string;
}

/** Escapes a value for one Markdown table cell. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** Renders a Markdown table from a header row and body rows. */
function table(head: string[], rows: string[][]): string {
  return [head, head.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n');
}

/** The limits page's "Ceilings" table as Markdown. */
export function ceilingsTable(limits: readonly AbuseLimit[]): string {
  return table(
    ['Surface', 'What is counted', 'Ceiling', 'Window', 'Counted for', 'Applies to', 'When you reach it'],
    limits.map((limit) => [
      surfaceLabel[limit.surface] ?? limit.surface,
      limit.description,
      amount(limit.default, limit.unit),
      windowLabel[limit.window] ?? limit.window,
      scopeLabel[limit.scope] ?? limit.scope,
      appliesToLabel[limit.appliesTo] ?? limit.appliesTo,
      limit.whenReached,
    ]),
  );
}

/** The limits page's self-hosted override table as Markdown. */
export function overridesTable(limits: readonly AbuseLimit[]): string {
  return table(
    ['Ceiling', 'Environment variable', 'Default'],
    limits.map((limit) => [limit.description, `\`${limit.env}\``, limit.default.toLocaleString('en-US')]),
  );
}

/**
 * Replaces each `<table>` whose body maps over `abuseLimits.limits` with the Markdown table it
 * renders: the one using `surfaceLabel` is the ceilings table, the one naming `limit.env` the
 * overrides table. Any other table is left as it is.
 */
export function renderLimitTables(markdown: string, limits: readonly AbuseLimit[]): string {
  return markdown.replace(/<table>[\s\S]*?<\/table>/g, (block) => {
    if (!block.includes('abuseLimits.limits.map')) return block;
    if (block.includes('surfaceLabel')) return ceilingsTable(limits);
    if (block.includes('limit.env')) return overridesTable(limits);
    return block;
  });
}

/**
 * Prefixes the base path to every root-relative Markdown link target (`](/x)` → `](/docs/x)`),
 * outside fenced code blocks. Protocol-relative (`//host`) and absolute URLs are left alone.
 */
export function prefixDocsLinks(markdown: string): string {
  return markdown
    .split(/(^```[\s\S]*?^```)/m)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\]\(\/(?!\/)/g, `](${BASE_PATH}/`)))
    .join('');
}
