// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { MetadataRoute } from 'next';
import { sitemapEntries } from '@/lib/sitemap-entries';
import { source } from '@/lib/source';

/** `/docs/sitemap.xml`: every published docs page. The loader has already dropped hidden pages. */
export default function sitemap(): MetadataRoute.Sitemap {
  return sitemapEntries(source.getPages().map((page) => page.url));
}
