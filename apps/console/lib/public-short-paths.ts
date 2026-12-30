// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The short public addresses people type for pages that live elsewhere on the site.
//
// The console owns every first segment the marketing zone does not, and reads it as an org slug, so
// before this list `/evidence`, `/self-host`, `/changelog` and `/compare` sent a signed-out visitor
// to `/login?next=…` — a stranger typing the obvious URL met a sign-in screen. Each is now a
// redirect declared in `next.config.ts` and reserved as an org slug in `lib/routing.ts`.
//
// Temporary (307), not permanent: where each one points may still move, and a cached 308 would
// keep sending browsers to the old place.
//
// No imports: `next.config.ts` reads this file, and the config is compiled without the `@/` alias.

/** The host that serves the install scripts; its `/self-host` is the installer, not a page. */
const INSTALL_HOST = "get.alethialabs.io";

/** Each short path and the public page it points to. */
export const PUBLIC_SHORT_PATHS: Readonly<Record<string, string>> = {
	// What is and is not proven: the generated beta goals page.
	"/evidence": "/beta",
	// Running it yourself: the open-source page with the one-line installer.
	"/self-host": "/open-source",
	// Every change, newest first: the News changelog the site footer links.
	"/changelog": "/news/changelog",
	// Which edition does what: the editions comparison in the docs.
	"/compare": "/docs/editions/compare",
};

/** The first path segments the short paths occupy, which no organization may take as its slug. */
export const PUBLIC_SHORT_PATH_SEGMENTS: readonly string[] = Object.keys(PUBLIC_SHORT_PATHS).map((path) => path.slice(1));

/** One `redirects()` entry, in the shape `next.config.ts` returns. */
interface PublicShortPathRedirect {
	source: string;
	destination: string;
	permanent: false;
	missing: { type: "host"; value: string }[];
}

/**
 * The short paths as Next redirects. Redirects run before rewrites, so every entry skips the
 * install host: `get.alethialabs.io/self-host` is the self-host installer script (a rewrite in
 * `next.config.ts`) and must keep answering with it.
 */
export function publicShortPathRedirects(): PublicShortPathRedirect[] {
	return Object.entries(PUBLIC_SHORT_PATHS).map(([source, destination]) => ({
		source,
		destination,
		permanent: false,
		missing: [{ type: "host", value: INSTALL_HOST }],
	}));
}
