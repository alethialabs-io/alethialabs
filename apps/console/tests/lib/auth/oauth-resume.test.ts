// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8038: resuming an MCP client's OAuth authorization after sign-in. The provider sends a
// signed-out authorize request to /login, signed; the server continues it once the sign-in sets a
// session, and the form only follows the URL the server answers.

import { describe, expect, it } from "vitest";
import { isOAuthResumeQuery, oauthResumeUrl } from "@/lib/auth/oauth-resume";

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
