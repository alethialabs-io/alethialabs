// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The PKCE, state and callback helpers of `pnpm mcp:matrix --login` (scripts/mcp-matrix/oauth.mjs,
// #7995). The flow end to end, against a fake authorization server, is the script's own
// `--self-test`; these pin the pieces a reviewer would otherwise take on trust.

import { describe, expect, it } from "vitest";
import {
	base64url,
	buildAuthorizeUrl,
	callbackPage,
	codeChallengeS256,
	createPkcePair,
	createState,
	escapeHtml,
	loopbackRedirectUri,
	readCallback,
	stateMatches,
} from "../../../../scripts/mcp-matrix/oauth.mjs";

/** RFC 7636 Appendix B: the verifier's octets and the challenge they must produce. */
const RFC7636_OCTETS = [
	116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214, 191, 240, 91, 88, 5, 88, 83,
	132, 141, 121,
];

describe("PKCE", () => {
	it("reproduces the RFC 7636 Appendix B example", () => {
		const verifier = base64url(Buffer.from(RFC7636_OCTETS));
		expect(verifier).toBe("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
		expect(codeChallengeS256(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
	});

	it("makes a fresh 43-character unreserved verifier and its S256 challenge each time", () => {
		const a = createPkcePair();
		const b = createPkcePair();
		expect(a.method).toBe("S256");
		expect(a.verifier).toMatch(/^[A-Za-z0-9\-._~]{43}$/);
		expect(a.challenge).toBe(codeChallengeS256(a.verifier));
		expect(a.verifier).not.toBe(b.verifier);
	});
});

describe("state", () => {
	it("is 256 bits of base64url, fresh each time", () => {
		const s = createState();
		expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(createState()).not.toBe(s);
	});

	it("matches only itself", () => {
		const s = createState();
		expect(stateMatches(s, s)).toBe(true);
		expect(stateMatches(s, `${s}x`)).toBe(false);
		expect(stateMatches(s, s.slice(0, -1))).toBe(false);
		expect(stateMatches(s, null)).toBe(false);
		expect(stateMatches("", "")).toBe(false);
	});
});

describe("the authorize URL", () => {
	it("carries the client, the loopback redirect, the scopes, state, the S256 challenge and the resource", () => {
		const url = new URL(
			buildAuthorizeUrl({
				authorizationEndpoint: "https://console.example.com/api/auth/oauth2/authorize",
				clientId: "https://console.example.com/api/oauth/clients/mcp-matrix.json",
				redirectUri: loopbackRedirectUri(40123),
				scopes: ["read", "plan", "apply"],
				state: "st",
				codeChallenge: "ch",
				resource: "https://console.example.com/api/mcp",
			}),
		);
		expect(url.origin + url.pathname).toBe("https://console.example.com/api/auth/oauth2/authorize");
		expect(Object.fromEntries(url.searchParams)).toEqual({
			response_type: "code",
			client_id: "https://console.example.com/api/oauth/clients/mcp-matrix.json",
			redirect_uri: "http://127.0.0.1:40123/callback",
			scope: "read plan apply",
			state: "st",
			code_challenge: "ch",
			code_challenge_method: "S256",
			resource: "https://console.example.com/api/mcp",
		});
	});

	it("refuses a port that is not one", () => {
		expect(() => loopbackRedirectUri(0)).toThrow();
		expect(() => loopbackRedirectUri(70000)).toThrow();
	});
});

describe("reading the callback", () => {
	const expectation = { state: "the-state", issuer: "https://console.example.com/api/auth", issParameterSupported: true };
	const read = (query: string) => readCallback(new URLSearchParams(query), expectation);

	it("takes the code from a callback with the right state and issuer", () => {
		expect(read("code=abc&state=the-state&iss=https%3A%2F%2Fconsole.example.com%2Fapi%2Fauth")).toEqual({ kind: "code", code: "abc" });
	});

	it("ignores a callback without this attempt's state, so it cannot end the login", () => {
		expect(read("code=abc&state=other")).toEqual({ kind: "foreign" });
		expect(read("error=access_denied")).toEqual({ kind: "foreign" });
	});

	it("refuses another issuer, and a missing one when the server says it sends it", () => {
		expect(read("code=abc&state=the-state&iss=https%3A%2F%2Fevil.example").kind).toBe("error");
		expect(read("code=abc&state=the-state").kind).toBe("error");
		expect(readCallback(new URLSearchParams("code=abc&state=the-state"), { ...expectation, issParameterSupported: false })).toEqual({ kind: "code", code: "abc" });
	});

	it("reports a denial in words, and an error with neither code nor error", () => {
		const iss = "iss=https%3A%2F%2Fconsole.example.com%2Fapi%2Fauth";
		const denied = read(`error=access_denied&state=the-state&${iss}`);
		expect(denied.kind === "error" ? denied.message : null).toBe("access was not allowed in the browser");
		expect(read(`state=the-state&${iss}`).kind).toBe("error");
	});
});

describe("the callback page", () => {
	it("says the sign-in finished and sends the reader back to the terminal", () => {
		const page = callbackPage(true, "");
		expect(page.startsWith("<!doctype html>")).toBe(true);
		expect(page).toContain("<h1>You&#39;re signed in</h1>");
		expect(page).toContain("Return to your terminal; the matrix is running. You can close this tab.");
		expect(page).not.toContain("class=\"reason\"");
	});

	it("draws the [ Alethia · LABS ] lockup inline", () => {
		const page = callbackPage(true, "");
		expect(page).toContain('aria-label="Alethia Labs"');
		expect(page).toContain('d="M11 6 H6.5 V26 H11"');
		expect(page).toContain('d="M21 6 H25.5 V26 H21"');
		expect(page).toMatch(/ah-mark__alethia[^>]*>Alethia</);
		expect(page).toMatch(/ah-mark__labs[^>]*>LABS</);
		expect(page).toContain("ah-mark__dot");
	});

	it("shows the error state with its reason escaped", () => {
		const page = callbackPage(false, '<script>alert("x")</script> & more');
		expect(page).toContain("<h1>Sign-in didn&#39;t finish</h1>");
		expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; more");
		expect(page).not.toContain("<script>");
	});

	it("is self-contained and themes for dark and light", () => {
		for (const page of [callbackPage(true, ""), callbackPage(false, "denied")]) {
			// Nothing is fetched: no URL, external stylesheet, script, font or image.
			expect(page).not.toMatch(/https?:\/\//);
			expect(page).not.toMatch(/<(script|link|img)\b/);
			expect(page).toContain("@media (prefers-color-scheme: light)");
			expect(page).toContain("color-scheme:dark light");
		}
	});

	it("escapes every HTML-significant character", () => {
		expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
	});
});
