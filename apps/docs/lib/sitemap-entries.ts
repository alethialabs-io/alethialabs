// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The docs' public address. The docs are served under the main site's `/docs`, so a page's canonical
 * URL is this plus the loader's URL.
 */
const DOCS_URL = 'https://alethialabs.io/docs';

/**
 * The sitemap entries for the loader's page URLs (`/` for the home page, `/a/b` otherwise), as
 * absolute production URLs with no trailing slash, sorted. No `lastModified`: the build does not know
 * when a page last changed, and a build date on every page would be wrong.
 *
 * Pure, with no imports, so apps/console/tests/lib/ai/agent-discovery/docs-markdown.test.ts loads it
 * by path.
 */
export function sitemapEntries(pageUrls: readonly string[]): { url: string }[] {
  return pageUrls
    .map((url) => `${DOCS_URL}${url.replace(/\/+$/, '')}`)
    .sort()
    .map((url) => ({ url }));
}
