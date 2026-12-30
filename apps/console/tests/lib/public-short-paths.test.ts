// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The short public addresses (lib/public-short-paths.ts). On prod (2026-12-30) `/evidence`,
// `/self-host`, `/changelog` and `/compare` were read as org slugs by the `/{org}` wildcard, so a
// signed-out visitor was sent to `/login?next=…`. Each is now a temporary redirect declared in
// next.config.ts and a reserved slug — and none of them may fire on the install host, where
// `/self-host` is the installer script.

import { describe, expect, it } from "vitest";

import { PUBLIC_SHORT_PATHS, publicShortPathRedirects } from "@/lib/public-short-paths";
import { RESERVED_SLUGS, reservedOrgSlugRefusal } from "@/lib/routing";
import config, { type NextConfigInput } from "../../next.config";

interface RedirectRule {
	source: string;
	destination: string;
	permanent?: boolean;
	missing?: unknown;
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

describe("the short public addresses", () => {
	it.each([
		["/evidence", "/beta"],
		["/self-host", "/open-source"],
		["/changelog", "/news/changelog"],
		["/compare", "/docs/editions/compare"],
	])("%s redirects to %s, off the install host", async (source, destination) => {
		const rules = await configuredRedirects();
		const rule = rules.find((r) => r.source === source);
		expect(rule).toEqual({
			source,
			destination,
			permanent: false,
			missing: [{ type: "host", value: "get.alethialabs.io" }],
		});
	});

	it("declares every short path", async () => {
		const rules = await configuredRedirects();
		expect(rules).toEqual(expect.arrayContaining(publicShortPathRedirects()));
	});

	it("reserves every short path as an org slug, so no org can sit behind a redirect", () => {
		for (const path of Object.keys(PUBLIC_SHORT_PATHS)) {
			const segment = path.slice(1);
			expect(RESERVED_SLUGS.has(segment)).toBe(true);
			expect(reservedOrgSlugRefusal(segment.toUpperCase())).not.toBeNull();
		}
	});
});
