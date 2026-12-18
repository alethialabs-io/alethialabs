// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The PKCE, state and callback helpers of `pnpm mcp:matrix --login` (scripts/mcp-matrix/oauth.mjs,
// #7995). The flow end to end, against a fake authorization server, is the script's own
// `--self-test`; these pin the pieces a reviewer would otherwise take on trust, the refresh grant
// (#9287) among them.

import { describe, expect, it } from "vitest";
import {
	base64url,
	buildAuthorizeUrl,
	callbackPage,
	codeChallengeS256,
	createPkcePair,
	createRefresher,
	createState,
	documentOffersRefresh,
	escapeHtml,
	exchangeCode,
	LoginError,
	loopbackRedirectUri,
	readCallback,
	refreshAccessToken,
	scopesToRequest,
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

const TOKEN_ENDPOINT = "https://console.example.com/api/auth/oauth2/token";
const CLIENT_ID = "https://console.example.com/api/oauth/clients/agent-path.json";
const RESOURCE = "https://console.example.com/api/mcp";

/** One request the fake token endpoint received: its form fields. */
type SeenForm = Record<string, string>;

/**
 * A fake token endpoint: records each request's form and answers with `answer(form, n)`, n counting
 * from 1. It is the `fetch` the helpers are given.
 */
function fakeTokenEndpoint(answer: (form: URLSearchParams, n: number) => { status: number; body: unknown }) {
	const seen: SeenForm[] = [];
	const fetchImpl = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const form = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : String(init?.body ?? ""));
		seen.push(Object.fromEntries(form));
		const { status, body } = answer(form, seen.length);
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	};
	return { seen, fetchImpl };
}

describe("the refresh token", () => {
	const offering = { grant_types: ["authorization_code", "refresh_token"], scope: "read plan offline_access" };

	it("is asked for only when the client wants one and its document offers one", () => {
		expect(documentOffersRefresh(offering)).toBe(true);
		expect(documentOffersRefresh({ grant_types: ["authorization_code"], scope: "read plan offline_access" })).toBe(false);
		expect(documentOffersRefresh({ grant_types: ["authorization_code", "refresh_token"], scope: "read plan" })).toBe(false);
		expect(documentOffersRefresh(null)).toBe(false);
		expect(scopesToRequest(["read", "plan"], true, offering)).toEqual(["read", "plan", "offline_access"]);
		expect(scopesToRequest(["read", "plan"], false, offering)).toEqual(["read", "plan"]);
		expect(scopesToRequest(["read", "plan"], true, { grant_types: ["authorization_code"], scope: "read plan" })).toEqual(["read", "plan"]);
	});

	it("comes back from the code exchange when the server issues one, and is null when it does not", async () => {
		const withRefresh = fakeTokenEndpoint(() => ({
			status: 200,
			body: { access_token: "at-1", token_type: "Bearer", expires_in: 3600, scope: "read offline_access", refresh_token: "rt-1" },
		}));
		const a = await exchangeCode(
			{ tokenEndpoint: TOKEN_ENDPOINT, code: "c", verifier: "v", redirectUri: "http://127.0.0.1:1/callback", clientId: CLIENT_ID, resource: RESOURCE },
			withRefresh.fetchImpl,
		);
		expect(a).toEqual({ accessToken: "at-1", refreshToken: "rt-1", scope: "read offline_access", expiresIn: 3600 });

		const without = fakeTokenEndpoint(() => ({ status: 200, body: { access_token: "at-1", token_type: "Bearer", scope: "read" } }));
		const b = await exchangeCode(
			{ tokenEndpoint: TOKEN_ENDPOINT, code: "c", verifier: "v", redirectUri: "http://127.0.0.1:1/callback", clientId: CLIENT_ID, resource: RESOURCE },
			without.fetchImpl,
		);
		expect(b.refreshToken).toBeNull();
	});

	it("is traded as a public client, for the same resource, without asking for any scope", async () => {
		const endpoint = fakeTokenEndpoint(() => ({ status: 200, body: { access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" } }));
		const token = await refreshAccessToken({ tokenEndpoint: TOKEN_ENDPOINT, refreshToken: "rt-1", clientId: CLIENT_ID, resource: RESOURCE }, endpoint.fetchImpl);
		expect(token.accessToken).toBe("at-2");
		expect(token.refreshToken).toBe("rt-2");
		expect(endpoint.seen).toEqual([{ grant_type: "refresh_token", refresh_token: "rt-1", client_id: CLIENT_ID, resource: RESOURCE }]);
	});

	it("reports a refusal by its error fields only, never by the token", async () => {
		const endpoint = fakeTokenEndpoint(() => ({ status: 400, body: { error: "invalid_grant", error_description: "invalid refresh token" } }));
		const failure = await refreshAccessToken({ tokenEndpoint: TOKEN_ENDPOINT, refreshToken: "rt-secret", clientId: CLIENT_ID, resource: RESOURCE }, endpoint.fetchImpl).then(
			() => null,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(LoginError);
		expect(String(failure)).toContain("refused the refresh token: invalid_grant: invalid refresh token");
		expect(String(failure)).not.toContain("rt-secret");
	});
});

describe("the refresher", () => {
	it("sends the rotated refresh token each time, never one already used", async () => {
		const endpoint = fakeTokenEndpoint((_form, n) => ({ status: 200, body: { access_token: `at-${n + 1}`, token_type: "Bearer", refresh_token: `rt-${n + 1}` } }));
		const refresh = createRefresher({ tokenEndpoint: TOKEN_ENDPOINT, refreshToken: "rt-1", clientId: CLIENT_ID, resource: RESOURCE }, endpoint.fetchImpl);
		expect(await refresh()).toBe("at-2");
		expect(await refresh()).toBe("at-3");
		expect(endpoint.seen.map((f) => f.refresh_token)).toEqual(["rt-1", "rt-2"]);
	});

	it("keeps the refresh token when the server does not rotate it", async () => {
		const endpoint = fakeTokenEndpoint((_form, n) => ({ status: 200, body: { access_token: `at-${n + 1}`, token_type: "Bearer" } }));
		const refresh = createRefresher({ tokenEndpoint: TOKEN_ENDPOINT, refreshToken: "rt-1", clientId: CLIENT_ID, resource: RESOURCE }, endpoint.fetchImpl);
		await refresh();
		await refresh();
		expect(endpoint.seen.map((f) => f.refresh_token)).toEqual(["rt-1", "rt-1"]);
	});

	it("shares one exchange between calls made while it is in flight, so no token is sent twice", async () => {
		const endpoint = fakeTokenEndpoint((_form, n) => ({ status: 200, body: { access_token: `at-${n + 1}`, token_type: "Bearer", refresh_token: `rt-${n + 1}` } }));
		const refresh = createRefresher({ tokenEndpoint: TOKEN_ENDPOINT, refreshToken: "rt-1", clientId: CLIENT_ID, resource: RESOURCE }, endpoint.fetchImpl);
		const [a, b] = await Promise.all([refresh(), refresh()]);
		expect([a, b]).toEqual(["at-2", "at-2"]);
		expect(endpoint.seen).toHaveLength(1);
	});

	it("forgets its token after a refusal, so later calls fail without sending it again", async () => {
		const endpoint = fakeTokenEndpoint(() => ({ status: 400, body: { error: "invalid_grant" } }));
		const refresh = createRefresher({ tokenEndpoint: TOKEN_ENDPOINT, refreshToken: "rt-1", clientId: CLIENT_ID, resource: RESOURCE }, endpoint.fetchImpl);
		await expect(refresh()).rejects.toBeInstanceOf(LoginError);
		await expect(refresh()).rejects.toThrow("no refresh token left");
		expect(endpoint.seen).toHaveLength(1);
	});
});
