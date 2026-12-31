// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The addresses nothing is served at (lib/dead-paths.ts): the proxy answers each with the not-found
// page and status 404, with or without a session, and no organization can take one as its slug.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { isOrgSlug } from "@repo/org-slug";
import { AUTH_ALIAS_SEGMENTS } from "@/lib/auth/auth-routes";
import { ORG_PATH_HEADER } from "@/lib/authz/org-path";
import { DEAD_PATH_SEGMENTS, isDeadPath } from "@/lib/dead-paths";
import { MARKETING_PATHS } from "@/lib/marketing-zone";
import { PUBLIC_SHORT_PATH_SEGMENTS } from "@/lib/public-short-paths";
import { RESERVED_SLUGS, reservedOrgSlugRefusal } from "@/lib/routing";
import { config, proxy } from "@/proxy";

const SESSION = { cookie: "better-auth.session_token=s" };
const APP_ROOT = join(__dirname, "../..");

/** A request for `path` with any extra headers. */
const at = (path: string, headers: Record<string, string> = {}) =>
	new NextRequest(new Request(`https://console.example.invalid${path}`, { headers }));

/** The top-level route segments under `dir`, with route groups read through. */
function topLevelSegments(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => (/^\(.*\)$/.test(entry.name) ? topLevelSegments(join(dir, entry.name)) : [entry.name]));
}

describe("a dead address", () => {
	it.each(DEAD_PATH_SEGMENTS)("/%s is the not-found page with status 404, the same signed out and signed in", async (word) => {
		const [signedOut, signedIn] = await Promise.all([proxy(at(`/${word}`)), proxy(at(`/${word}`, SESSION))]);
		for (const res of [signedOut, signedIn]) {
			expect(res.status).toBe(404);
			expect(res.headers.get("x-middleware-rewrite")).toBe("https://console.example.invalid/_not-found");
			expect(res.headers.get("x-robots-tag")).toBe("noindex");
			expect(res.headers.get("location")).toBeNull();
		}
	});

	it.each(["/services/cloud?ref=old", "/wp-admin/setup.php", "/phpMyAdmin/index.php", "/services/"])(
		"%s is dead too",
		async (path) => {
			expect((await proxy(at(path))).status).toBe(404);
		},
	);

	it("is a path the proxy runs for", () => {
		const matcher = new RegExp(`^${config.matcher[0]}$`);
		expect(DEAD_PATH_SEGMENTS.filter((word) => !matcher.test(`/${word}`))).toEqual([]);
	});

	it("publishes its own path over one the client sent", async () => {
		const res = await proxy(at("/services", { [ORG_PATH_HEADER]: "/other-org" }));
		expect(res.headers.get(`x-middleware-request-${ORG_PATH_HEADER}`)).toBe("/services");
	});
});

describe("every other address is unchanged", () => {
	// An org address is not decided here: the proxy passes it on and the `[org]` pages send a
	// signed-out visitor to /login, whatever the name.
	it.each(["/acme", "/no-such-name", "/services-inc", "/acme/services", "/login", "/~/jobs", "/acme/~/jobs"])(
		"%s passes through, signed out and signed in",
		async (path) => {
			for (const res of [await proxy(at(path)), await proxy(at(path, SESSION))]) {
				expect(res.status).toBe(200);
				expect(res.headers.get("x-middleware-next")).toBe("1");
				expect(res.headers.get("x-middleware-rewrite")).toBeNull();
			}
		},
	);

	it("a private route still goes to the login page", async () => {
		const res = await proxy(at("/dashboard"));
		expect(res.status).toBe(307);
		expect(res.headers.get("location")).toBe("https://console.example.invalid/login?next=%2Fdashboard");
	});
});

describe("the list", () => {
	it("is refused as an organization slug, in any letter case", () => {
		expect(DEAD_PATH_SEGMENTS.filter((word) => !RESERVED_SLUGS.has(word))).toEqual([]);
		expect(DEAD_PATH_SEGMENTS.filter((word) => reservedOrgSlugRefusal(word.toUpperCase()) === null)).toEqual([]);
	});

	it("holds no address that something serves", () => {
		const served = new Set([
			...topLevelSegments(join(APP_ROOT, "app")),
			...readdirSync(join(APP_ROOT, "public")),
			...MARKETING_PATHS.map((path) => path.split("/")[1]),
			...AUTH_ALIAS_SEGMENTS,
			...PUBLIC_SHORT_PATH_SEGMENTS,
			"docs",
			"news",
			"ingest",
		]);
		expect(served.has("dashboard")).toBe(true);
		expect(DEAD_PATH_SEGMENTS.filter((word) => served.has(word))).toEqual([]);
	});

	it("is lowercase, which isDeadPath relies on", () => {
		expect(DEAD_PATH_SEGMENTS.filter((word) => word !== word.toLowerCase())).toEqual([]);
		expect(isDeadPath("/")).toBe(false);
	});

	it("has a migration that renames an organization already holding one of its words", () => {
		const file = join(APP_ROOT, "lib/db/migrations/0234_dead_path_org_slugs.sql");
		expect(existsSync(file)).toBe(true);
		const migration = readFileSync(file, "utf8");
		// `blog` was reserved from the start, so no organization ever held it.
		const missing = DEAD_PATH_SEGMENTS.filter(
			(word) => word !== "blog" && isOrgSlug(word) && !migration.includes(`'${word}'`),
		);
		expect(missing).toEqual([]);
	});
});
