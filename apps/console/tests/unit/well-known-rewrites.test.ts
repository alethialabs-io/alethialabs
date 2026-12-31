// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rewrites that make the RFC 9728 metadata path reachable at all (#3318).
//
// The route handler is useless without them: Better Auth is mounted at /api/auth, so nothing
// routed a root `.well-known` request anywhere, and the console's `/{org}` wildcard answered it
// with the HTML shell. `beforeFiles` is the half that matters — an `afterFiles` rewrite still
// loses to a page route, which is how the shell came to answer a discovery URL in the first place.

import { describe, expect, it } from "vitest";

import config, { type NextConfigInput } from "../../next.config";

interface RewriteRule {
	source: string;
	destination: string;
}

/** The `{ beforeFiles, afterFiles, fallback }` form of a `rewrites()` result. */
interface RewriteGroups {
	beforeFiles: RewriteRule[];
}

function hasRewrites(value: unknown): value is { rewrites: () => Promise<unknown> } {
	return (
		typeof value === "object" &&
		value !== null &&
		"rewrites" in value &&
		typeof value.rewrites === "function"
	);
}

function hasBeforeFiles(value: unknown): value is RewriteGroups {
	return (
		typeof value === "object" &&
		value !== null &&
		"beforeFiles" in value &&
		Array.isArray(value.beforeFiles)
	);
}

/** Resolves a config the way Next does: invoke it if it is a function, else use it as-is. */
async function resolveLikeNext(input: NextConfigInput): Promise<unknown> {
	return typeof input === "function"
		? await input("phase-production-build", { defaultConfig: {} })
		: input;
}

/** Resolve the config the way Next does, then read the rewrites it declares first. */
async function beforeFileRewrites(): Promise<RewriteRule[]> {
	const resolved = await resolveLikeNext(config);
	if (!hasRewrites(resolved)) throw new Error("the console config declares no rewrites()");

	const rewrites = await resolved.rewrites();
	// An array result would mean `afterFiles` semantics — which a page route beats.
	if (!hasBeforeFiles(rewrites)) {
		throw new Error("rewrites() no longer returns the beforeFiles/afterFiles form");
	}
	return rewrites.beforeFiles;
}

describe("the well-known OAuth discovery rewrites", () => {
	it("routes both documents, bare and with any suffix, before any page route", async () => {
		const rewrites = await beforeFileRewrites();

		// Discovery is a chain: the 401 points at the protected-resource document, whose
		// `authorization_servers` sends the client to the authorization-server one. Both are root
		// paths, so routing only the first leaves the client at the HTML shell one hop later.
		for (const document of ["oauth-protected-resource", "oauth-authorization-server"]) {
			expect(rewrites).toContainEqual({
				source: `/.well-known/${document}`,
				destination: `/api/oauth-metadata/${document}`,
			});
			// Broad on purpose: an unrecognised suffix must reach the handler's JSON 404 rather
			// than fall through to the HTML shell, which is the failure #3318 measured.
			expect(rewrites).toContainEqual({
				source: `/.well-known/${document}/:path*`,
				destination: `/api/oauth-metadata/${document}/:path*`,
			});
		}
	});
});

describe("every other well-known path", () => {
	it("answers a JSON 404 rather than the sign-in page, after every document the console serves", async () => {
		const rewrites = await beforeFileRewrites();
		const fallback = { source: "/.well-known/:path*", destination: "/api/agent-discovery/well-known-not-found" };
		expect(rewrites).toContainEqual(fallback);
		// Next takes the first rewrite that matches, so the fallback must come after every specific one.
		const at = rewrites.findIndex((rule) => rule.source === fallback.source);
		const specific = rewrites
			.map((rule, index) => ({ rule, index }))
			.filter(({ rule }) => rule.source.startsWith("/.well-known/") && rule.source !== fallback.source);
		expect(specific.length).toBeGreaterThan(0);
		for (const { index } of specific) expect(index).toBeLessThan(at);
	});

	it("routes the AI Catalog, the OpenAI domain challenge and security.txt to their documents, before the fallback", async () => {
		const rewrites = await beforeFileRewrites();
		const at = rewrites.findIndex((rule) => rule.source === "/.well-known/:path*");
		for (const rule of [
			{ source: "/.well-known/ai-catalog.json", destination: "/api/agent-discovery/ai-catalog" },
			{ source: "/.well-known/openai-apps-challenge", destination: "/api/agent-discovery/openai-apps-challenge" },
			{ source: "/.well-known/security.txt", destination: "/api/agent-discovery/security.txt" },
		]) {
			expect(rewrites).toContainEqual(rule);
			expect(rewrites.findIndex((r) => r.source === rule.source)).toBeLessThan(at);
		}
	});

	it("routes the public receipt-key document before the fallback", async () => {
		const rewrites = await beforeFileRewrites();
		const keys = rewrites.findIndex(
			(rule) =>
				rule.source === "/.well-known/alethia-receipt-keys.json" &&
				rule.destination === "/api/elench/receipt-keys",
		);
		const fallback = rewrites.findIndex((rule) => rule.source === "/.well-known/:path*");
		expect(keys).toBeGreaterThanOrEqual(0);
		expect(keys).toBeLessThan(fallback);
	});
});
