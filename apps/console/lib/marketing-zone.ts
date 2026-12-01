// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Single source of truth for the marketing zone's owned paths: apps/console/marketing-zones.json.
// It is an internal path map, read only by this module and scripts/check-marketing-routes.mjs;
// it was renamed off the Vercel-magic microfrontends filename (c44b00793) because turbo
// auto-parses that name and rejects its assetPrefix key. Everything else derives from it. RESERVED_SLUGS (lib/routing.ts) is computed from here, so a
// path added to marketing-zones.json is reserved automatically — it can never drift from
// the routing. The Caddy mirrors (deploy/caddy/marketing.caddy.example and its twins) are
// kept honest by scripts/check-marketing-routes.mjs. The marketing site itself is built from
// the private web repository (#7969); this map is what the console knows of it.

import { ORG_SLUG_PATTERN } from "@repo/org-slug";
import microfrontends from "@/marketing-zones.json";

/** The marketing zone's routing paths, exactly as declared in marketing-zones.json
 * (e.g. "/", "/pricing", "/contact/:path*", "/mkt-assets/:path*", "/favicon.ico"). */
export const MARKETING_PATHS: string[] =
	microfrontends.applications.marketing.routing.flatMap((r) => r.paths);

/** The marketing zone's static asset prefix (no leading/trailing slash), e.g. "mkt-assets". */
export const MARKETING_ASSET_PREFIX: string =
	microfrontends.applications.marketing.assetPrefix;

/**
 * The top-level path segments the marketing zone owns, as reservable org slugs. Derived
 * from MARKETING_PATHS: take the first segment of each path, drop the bare root and any
 * token that does not match the org-slug shape (`ORG_SLUG_PATTERN`, @repo/org-slug):
 * params like `:path*`, dotted files like `favicon.ico` — neither can be an org slug, so neither
 * can collide with one. Deduped. Yields e.g. pricing, enterprise, contact, terms, privacy,
 * cookies, acceptable-use, mkt-assets.
 */
export const MARKETING_RESERVED_SEGMENTS: string[] = [
	...new Set(
		MARKETING_PATHS.map((p) => p.replace(/^\//, "").split("/")[0]).filter((seg) =>
			ORG_SLUG_PATTERN.test(seg),
		),
	),
];
