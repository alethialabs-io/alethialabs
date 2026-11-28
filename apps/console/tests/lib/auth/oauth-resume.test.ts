// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8038: resuming an MCP client's OAuth authorization after sign-in. The provider sends a
// signed-out authorize request to /login, signed; the server continues it once the sign-in sets a
// session, and the form only follows the URL the server answers.

import { describe, expect, it } from "vitest";
import {
	isOAuthResumeQuery,
	oauthAuthorizeContinuation,
	oauthResumeExpired,
	oauthResumeUrl,
	signedOAuthQuery,
} from "@/lib/auth/oauth-resume";

/** The query the provider's signed-out redirect gives /login (values are placeholders). */
const SIGNED =
	"response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Fclient.json&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb" +
	"&code_challenge=x&code_challenge_method=S256&state=s&exp=1&ba_iat=1&ba_param=client_id&sig=abc";

describe("isOAuthResumeQuery", () => {
	it("is true for the provider's signed authorize request", () => {
		expect(isOAuthResumeQuery(new URLSearchParams(SIGNED))).toBe(true);
	});

	it("is false for an authorize-shaped query with no signature", () => {
		const params = new URLSearchParams(SIGNED);
		params.delete("sig");
		expect(isOAuthResumeQuery(params)).toBe(false);
	});

	it("is false for an ordinary login page", () => {
		expect(isOAuthResumeQuery(new URLSearchParams("next=%2Fdashboard"))).toBe(false);
	});
});

describe("oauthResumeUrl", () => {
	it("follows the after-sign-in hook's answer to the client's redirect_uri", () => {
		expect(oauthResumeUrl({ redirect: true, url: "https://claude.ai/cb?code=c&state=s" })).toBe(
			"https://claude.ai/cb?code=c&state=s",
		);
	});

	it("follows a relative answer (the consent page)", () => {
		expect(oauthResumeUrl({ redirect: true, url: "/auth/oauth/consent?client_id=x" })).toBe(
			"/auth/oauth/consent?client_id=x",
		);
	});

	it("follows a native client's own scheme", () => {
		expect(oauthResumeUrl({ redirect: true, url: "cursor://anysphere.cursor-mcp/oauth/callback?code=c" })).toBe(
			"cursor://anysphere.cursor-mcp/oauth/callback?code=c",
		);
	});

	it("refuses a dangerous scheme", () => {
		expect(oauthResumeUrl({ redirect: true, url: "javascript:alert(1)" })).toBeNull();
		expect(oauthResumeUrl({ redirect: true, url: "data:text/html,x" })).toBeNull();
	});

	it("is null for a plain sign-in answer (no OAuth continuation)", () => {
		expect(oauthResumeUrl({ token: "t", user: { id: "u" } })).toBeNull();
		expect(oauthResumeUrl({ redirect: false, url: "https://claude.ai/cb" })).toBeNull();
		expect(oauthResumeUrl(null)).toBeNull();
	});
});

describe("signedOAuthQuery (#8042)", () => {
	it("keeps the signed parameters, ba_param and sig, and drops the rest", () => {
		const out = new URLSearchParams(signedOAuthQuery("?client_id=c&exp=9&ba_param=client_id&ba_param=exp&sig=s&next=%2Fx") ?? "");
		expect([...out.keys()].sort()).toEqual(["ba_param", "ba_param", "client_id", "exp", "sig"]);
		expect(out.has("next")).toBe(false);
	});

	it("is null with no signature, or no list of signed names", () => {
		expect(signedOAuthQuery("?client_id=c&ba_param=client_id")).toBeNull();
		expect(signedOAuthQuery("?client_id=c&sig=s")).toBeNull();
	});
});

describe("oauthResumeExpired (#8042)", () => {
	const now = new Date("2026-11-28T12:00:00Z");
	const seconds = now.getTime() / 1000;

	it("is true once exp is in the past, false before", () => {
		expect(oauthResumeExpired(new URLSearchParams(`exp=${seconds - 1}`), now)).toBe(true);
		expect(oauthResumeExpired(new URLSearchParams(`exp=${seconds + 600}`), now)).toBe(false);
	});

	it("leaves a missing or unreadable exp to the server", () => {
		expect(oauthResumeExpired(new URLSearchParams(""), now)).toBe(false);
		expect(oauthResumeExpired(new URLSearchParams("exp=soon"), now)).toBe(false);
	});
});

describe("oauthAuthorizeContinuation (#8042)", () => {
	it("is the authorize request without the signature's parameters", () => {
		const url = new URL(oauthAuthorizeContinuation(SIGNED), "https://c.test");
		expect(url.pathname).toBe("/api/auth/oauth2/authorize");
		for (const name of ["sig", "exp", "ba_iat", "ba_param", "ba_pl"]) expect(url.searchParams.has(name)).toBe(false);
		expect(url.searchParams.get("client_id")).toBe("https://claude.ai/client.json");
		expect(url.searchParams.get("state")).toBe("s");
	});

	it("drops prompt=login, which would send a person who just signed in back to sign in", () => {
		const login = new URL(oauthAuthorizeContinuation(`${SIGNED}&prompt=login`), "https://c.test");
		expect(login.searchParams.has("prompt")).toBe(false);
		const mixed = new URL(oauthAuthorizeContinuation(`${SIGNED}&prompt=login%20consent`), "https://c.test");
		expect(mixed.searchParams.get("prompt")).toBe("consent");
	});
});
