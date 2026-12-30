// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { docs } from 'fumadocs-mdx:collections/server';
import { type InferPageType, loader } from 'fumadocs-core/source';
import { lucideIconsPlugin } from 'fumadocs-core/source/lucide-icons';
import abuseLimits from '../generated/abuse-limits.json';
import { prefixDocsLinks, renderLimitTables } from './llm-markdown';

const content = docs.toFumadocsSource();

/** True unless the file is a page whose frontmatter says `availability: hidden` (see source.config.ts). */
function isPublished(file: (typeof content.files)[number]): boolean {
  return file.type !== 'page' || file.data.availability !== 'hidden';
}

// See https://fumadocs.dev/docs/headless/source-api for more info.
// Hidden pages are dropped HERE, once: the page tree, search (app/api/search), llms-full.txt and the
// Markdown route (app/llms.mdx) all read this loader, so none of them can still serve one.
export const source = loader({
  baseUrl: '/',
  source: { ...content, files: content.files.filter(isPublished) },
  plugins: [lucideIconsPlugin()],
});

export function getPageImage(page: InferPageType<typeof source>) {
  const segments = [...page.slugs, 'image.png'];

  return {
    segments,
    url: `/og/${segments.join('/')}`,
  };
}

/**
 * A page as Markdown for agents (app/llms.mdx, llms-full.txt): its title, then its processed text
 * with links that keep the `/docs` base path and the limits tables rendered (lib/llm-markdown.ts).
 */
export async function getLLMText(page: InferPageType<typeof source>) {
  const processed = await page.data.getText('processed');
  const text = prefixDocsLinks(renderLimitTables(processed, abuseLimits.limits));

  return `# ${page.data.title}

${text}`;
}
