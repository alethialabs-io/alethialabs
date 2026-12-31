// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// First path segments nothing is ever served at: the site answers them with a real 404.
//
// The console reads every first segment no other list claims as an org slug, so an address like
// `/services`, from an old link or a crawler's guess, sent a signed-out visitor to `/login?next=…`.
// `proxy.ts` now answers these words with the not-found page and status 404, signed in or out,
// before anything is looked up. The rule reads this list and nothing else, so its answer does not
// depend on whether a name exists.
//
// `lib/routing.ts` spreads this list into RESERVED_SLUGS, the set every slug check refuses, so an
// organization cannot take a word the proxy answers 404.
//
// ADDING A WORD. Not one that a console route, a rewrite, a redirect or the marketing zone serves
// (tests/lib/dead-paths.test.ts checks them). And if the word has the shape of an org slug, an
// organization may already hold it: ship a migration that renames it, as 0234 did, or its members
// lose their pages. REMOVING ONE: when a page is built at the address, delete the word here.
//
// No imports: the proxy bundle and client components both reach this file.

/** The dead first segments, lowercase. Everything below one (`/wp-admin/setup.php`) is dead too. */
export const DEAD_PATH_SEGMENTS: readonly string[] = [
	// Generic company-site addresses that never had a page here.
	"services",
	"service",
	"consulting",
	"consultancy",
	"agency",
	"solutions",
	"products",
	"portfolio",
	"clients",
	"careers",
	"jobs",
	"team",
	// The blog became News. On the hosted service Caddy redirects /blog to /news before the console
	// sees it; a self-hosted instance has neither, and there it is a page that does not exist.
	"blog",
	// Addresses automated scanners ask every site for.
	"wp-admin",
	"wp-content",
	"wp-includes",
	"wp-login.php",
	"xmlrpc.php",
	"admin.php",
	"phpmyadmin",
	"cgi-bin",
	".env",
	".git",
];

const DEAD = new Set(DEAD_PATH_SEGMENTS);

/** Whether `pathname`'s first segment is a dead one, in any letter case (`/phpMyAdmin/index.php`). */
export function isDeadPath(pathname: string): boolean {
	const first = pathname.split("/").find(Boolean);
	return first !== undefined && DEAD.has(first.toLowerCase());
}
