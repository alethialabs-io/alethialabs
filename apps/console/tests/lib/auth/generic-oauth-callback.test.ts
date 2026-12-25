// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The generic OAuth providers' callback address (lib/auth/generic-oauth-callback.ts): the helpers,
// and a guard holding the address the console sends equal to the one the deployment docs tell an
// operator to register. On 2026-12-25 the two diverged — Better Auth 1.7 moved the callback to
// `/callback/<id>` while every registered OAuth app still named `/oauth2/callback/<id>` — and GitLab
// and Bitbucket refused every connection in production.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	GENERIC_OAUTH_CALLBACK_PREFIX,
	GENERIC_OAUTH_PROVIDER_IDS,
	coreCallbackURLFor,
	genericOAuthRedirectURI,
	isGenericOAuthProviderId,
	toCoreCallbackRequest,
} from "@/lib/auth/generic-oauth-callback";

const REPO = resolve(__dirname, "../../../../..");

describe("genericOAuthRedirectURI", () => {
	it("names the registered oauth2 path on the console's origin", () => {
		expect(genericOAuthRedirectURI("https://alethialabs.io", "gitlab")).toBe(
			"https://alethialabs.io/api/auth/oauth2/callback/gitlab",
		);
		expect(genericOAuthRedirectURI("https://alethialabs.io", "bitbucket")).toBe(
			"https://alethialabs.io/api/auth/oauth2/callback/bitbucket",
		);
	});

	it("uses only the origin when the base URL already carries /api/auth", () => {
		expect(genericOAuthRedirectURI("https://console.example.com/api/auth", "gitlab")).toBe(
			"https://console.example.com/api/auth/oauth2/callback/gitlab",
		);
	});
});

describe("coreCallbackURLFor", () => {
	it("moves a registered callback to Better Auth's core callback with the query intact", () => {
		const core = coreCallbackURLFor(
			"https://alethialabs.io/api/auth/oauth2/callback/gitlab?code=c%2F1&state=s-1&iss=x",
		);
		expect(core?.toString()).toBe(
			"https://alethialabs.io/api/auth/callback/gitlab?code=c%2F1&state=s-1&iss=x",
		);
	});

	it("refuses a provider that is not a generic one", () => {
		expect(coreCallbackURLFor("https://alethialabs.io/api/auth/oauth2/callback/github?code=c")).toBeNull();
		expect(coreCallbackURLFor("https://alethialabs.io/api/auth/oauth2/callback/gitlab/x")).toBeNull();
		expect(coreCallbackURLFor("https://alethialabs.io/api/auth/callback/gitlab")).toBeNull();
	});

	it("knows exactly the generic providers", () => {
		expect(GENERIC_OAUTH_PROVIDER_IDS).toEqual(["gitlab", "bitbucket"]);
		expect(isGenericOAuthProviderId("gitlab")).toBe(true);
		expect(isGenericOAuthProviderId("google")).toBe(false);
	});
});

describe("toCoreCallbackRequest", () => {
	it("keeps the method, cookies and query of a GET", async () => {
		const forwarded = await toCoreCallbackRequest(
			new Request("https://app.test/api/auth/oauth2/callback/bitbucket?code=abc&state=xyz", {
				headers: { cookie: "better-auth.state=signed; other=1", "cf-connecting-ip": "203.0.113.7" },
			}),
		);
		expect(forwarded?.method).toBe("GET");
		expect(forwarded?.url).toBe("https://app.test/api/auth/callback/bitbucket?code=abc&state=xyz");
		expect(forwarded?.headers.get("cookie")).toBe("better-auth.state=signed; other=1");
		expect(forwarded?.headers.get("cf-connecting-ip")).toBe("203.0.113.7");
	});

	it("keeps the body of a form_post", async () => {
		const forwarded = await toCoreCallbackRequest(
			new Request("https://app.test/api/auth/oauth2/callback/gitlab", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: "code=abc&state=xyz",
			}),
		);
		expect(forwarded?.method).toBe("POST");
		expect(forwarded?.url).toBe("https://app.test/api/auth/callback/gitlab");
		expect(await forwarded?.text()).toBe("code=abc&state=xyz");
	});

	it("answers null for an unknown provider", async () => {
		expect(
			await toCoreCallbackRequest(new Request("https://app.test/api/auth/oauth2/callback/evil")),
		).toBeNull();
	});
});

/** Every `/api/auth/…/<id>` path a document names for a generic provider, as [prefix, id]. */
function documentedCallbackPaths(text: string): Array<[string, string]> {
	const found: Array<[string, string]> = [];
	for (const match of text.matchAll(/(\/api\/auth\/(?:[a-z0-9]+\/)*)(gitlab|bitbucket)\b/g)) {
		found.push([match[1] ?? "", match[2] ?? ""]);
	}
	return found;
}

describe("the documented callback URL is the one the console sends", () => {
	const docs = [
		"deploy/prod/secrets.local.env.example",
		"apps/docs/content/docs/self-host/configuration.mdx",
	];

	for (const doc of docs) {
		it(`${doc} names /api/auth/oauth2/callback/<id> for every generic provider`, () => {
			const paths = documentedCallbackPaths(readFileSync(resolve(REPO, doc), "utf8"));
			for (const id of GENERIC_OAUTH_PROVIDER_IDS) {
				expect(paths.some(([, named]) => named === id), `${doc} names no callback for ${id}`).toBe(true);
			}
			for (const [prefix, id] of paths) {
				expect(`${prefix}${id}`).toBe(`${GENERIC_OAUTH_CALLBACK_PREFIX}${id}`);
			}
			for (const id of GENERIC_OAUTH_PROVIDER_IDS) {
				expect(new URL(genericOAuthRedirectURI("https://x.test", id)).pathname).toBe(
					`${GENERIC_OAUTH_CALLBACK_PREFIX}${id}`,
				);
			}
		});
	}

	it("deploy/prod/.env.production.example names the same path pattern", () => {
		const text = readFileSync(resolve(REPO, "deploy/prod/.env.production.example"), "utf8");
		expect(text).toContain(`${GENERIC_OAUTH_CALLBACK_PREFIX}:id`);
	});
});
