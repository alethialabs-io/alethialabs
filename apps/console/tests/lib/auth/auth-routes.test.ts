// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The auth pages' other spellings (lib/auth/auth-routes.ts). On prod (2026-12-21) `/sign-up` was read
// as an org slug by the `/{org}` wildcard: a signed-out visitor was sent to `/login?next=%2Fsign-up`,
// and the account they created landed on the 404 page. Each alias is now a permanent redirect,
// declared in next.config.ts (which runs before the proxy and every page route), and a reserved slug.

import { describe, expect, it } from "vitest";

import { AUTH_PATH_ALIASES, authAliasRedirects, isAuthPagePath } from "@/lib/auth/auth-routes";
import { RESERVED_SLUGS, reservedOrgSlugRefusal } from "@/lib/routing";
import config, { type NextConfigInput } from "../../../next.config";

interface RedirectRule {
	source: string;
	destination: string;
	permanent?: boolean;
	statusCode?: number;
}

function hasRedirects(value: unknown): value is { redirects: () => Promise<unknown> } {
	return (
		typeof value === "object" && value !== null && "redirects" in value && typeof value.redirects === "function"
	);
}

function isRedirectRule(value: unknown): value is RedirectRule {
	return (
		typeof value === "object" &&
		value !== null &&
		"source" in value &&
		typeof value.source === "string" &&
		"destination" in value &&
		typeof value.destination === "string"
	);
}

/** Resolves a config the way Next does: invoke it if it is a function, else use it as-is. */
async function resolveLikeNext(input: NextConfigInput): Promise<unknown> {
	return typeof input === "function" ? await input("phase-production-build", { defaultConfig: {} }) : input;
}

/** The redirects the console's real config declares. */
async function configuredRedirects(): Promise<RedirectRule[]> {
	const resolved = await resolveLikeNext(config);
	if (!hasRedirects(resolved)) throw new Error("the console config declares no redirects()");
	const rules = await resolved.redirects();
	if (!Array.isArray(rules)) throw new Error("redirects() did not return an array");
	return rules.filter(isRedirectRule);
}

describe("the auth page aliases", () => {
	it.each([
		["/sign-up", "/signup"],
		["/register", "/signup"],
		["/sign-in", "/login"],
		["/signin", "/login"],
		["/log-in", "/login"],
	])("%s permanently redirects to %s in the console's config", async (source, destination) => {
		const rules = await configuredRedirects();
		const rule = rules.find((r) => r.source === source);
		// `permanent: true` is Next's 308: the method is kept, and Next carries the query over itself,
		// so `/sign-up?next=/x` arrives at `/signup?next=/x`. No `statusCode` may override it.
		expect(rule).toEqual({ source, destination, permanent: true });
	});

	it("declares every alias and nothing that would capture the canonical pages", async () => {
		const rules = await configuredRedirects();
		expect(rules).toEqual(expect.arrayContaining(authAliasRedirects()));
		for (const rule of rules) {
			expect(rule.source).not.toBe("/signup");
			expect(rule.source).not.toBe("/login");
			// A pattern source (`:param`, `(.*)`) would also match more than the one spelling.
			expect(rule.source).not.toMatch(/[:(*]/);
		}
	});

	it("points every alias at one of the two real pages", () => {
		for (const destination of Object.values(AUTH_PATH_ALIASES)) {
			expect(["/signup", "/login"]).toContain(destination);
		}
	});

	it("reserves every alias as an org slug, so no org can sit behind a redirect", () => {
		for (const alias of Object.keys(AUTH_PATH_ALIASES)) {
			const segment = alias.slice(1);
			expect(RESERVED_SLUGS.has(segment)).toBe(true);
			expect(reservedOrgSlugRefusal(segment.toUpperCase())).not.toBeNull();
		}
	});
});

describe("isAuthPagePath", () => {
	it.each(["/signup", "/login", "/login/", "/auth/signin", "/sign-up", "/SIGN-IN", "/register/x"])(
		"%s is an auth page",
		(path) => {
			expect(isAuthPagePath(path)).toBe(true);
		},
	);

	it.each(["/", "/dashboard", "/signups", "/login-help", "/auth/oauth/consent", "/acme/sign-up"])(
		"%s is not",
		(path) => {
			expect(isAuthPagePath(path)).toBe(false);
		},
	);
});
