// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's two sign-in pages, and the other spellings people type for them.
//
// `/signup` and `/login` are the only auth pages. Every other first segment is read as an org slug
// by the `/{org}` wildcard, so before this list `/sign-up` was "an org", the private layout sent a
// signed-out visitor to `/login?next=%2Fsign-up`, and the account they then created landed on
// `next=/sign-up` — the 404 page. The aliases are permanent redirects (308, query kept) declared in
// `next.config.ts`, reserved as org slugs in `lib/routing.ts`, and refused as a post-auth `next`
// by `lib/auth/safe-next.ts`.
//
// No imports: `next.config.ts` reads this file, and the config is compiled without the `@/` alias.

/** The canonical sign-up page. */
const SIGN_UP_PATH = "/signup";

/** The canonical sign-in page. */
const SIGN_IN_PATH = "/login";

/**
 * Each alias and the page it redirects to. The legacy `/auth/signin` is redirected by `proxy.ts`,
 * which predates this list; it is named in {@link isAuthPagePath} all the same.
 */
export const AUTH_PATH_ALIASES: Readonly<Record<string, typeof SIGN_UP_PATH | typeof SIGN_IN_PATH>> = {
	"/sign-up": SIGN_UP_PATH,
	"/register": SIGN_UP_PATH,
	"/sign-in": SIGN_IN_PATH,
	"/signin": SIGN_IN_PATH,
	"/log-in": SIGN_IN_PATH,
};

/** The first path segments the aliases occupy, which no organization may take as its slug. */
export const AUTH_ALIAS_SEGMENTS: readonly string[] = Object.keys(AUTH_PATH_ALIASES).map((path) => path.slice(1));

/** One `redirects()` entry, in the shape `next.config.ts` returns. */
interface AuthAliasRedirect {
	source: string;
	destination: string;
	permanent: true;
}

/**
 * The aliases as Next redirects. `permanent: true` is a 308, which keeps the method; Next carries
 * the query string over by itself, so `/sign-up?next=/x` arrives at `/signup?next=/x`.
 */
export function authAliasRedirects(): AuthAliasRedirect[] {
	return Object.entries(AUTH_PATH_ALIASES).map(([source, destination]) => ({
		source,
		destination,
		permanent: true,
	}));
}

/**
 * Whether `pathname` is a sign-in or sign-up page, canonical or alias, with or without a trailing
 * slash or a subpath. Case-insensitive, so `/Sign-Up` is one too. `/auth/oauth/consent` is not: it
 * is where an OAuth authorization resumes after sign-in, and is a legitimate place to return to.
 */
export function isAuthPagePath(pathname: string): boolean {
	const path = pathname.toLowerCase();
	const pages = [SIGN_UP_PATH, SIGN_IN_PATH, "/auth/signin", ...Object.keys(AUTH_PATH_ALIASES)];
	return pages.some((page) => path === page || path.startsWith(`${page}/`));
}
