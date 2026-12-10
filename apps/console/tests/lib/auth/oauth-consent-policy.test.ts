// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// When the MCP authorization server answers with a code WITHOUT showing the consent screen (#8082).
//
// This runs the REAL request pipeline: lib/auth/index.ts as built, the installed better-auth and
// @better-auth/mcp (whose authorize endpoint makes the decision), against an in-memory adapter, driven
// through `auth.handler` with real Requests the way the catch-all route is. The configuration test in
// tests/lib/auth/index.test.ts mocks mcp() and so cannot see the decision; an upgrade or an option
// that changed it would leave that suite green. This one goes red.
//
// The policy pinned here:
//   · a client the person has never consented to is sent to the consent page, with or without
//     `prompt` — there is no trusted-client list and no client is marked to skip consent;
//   · a repeat request is answered with a code only when the recorded consent AND the person's live
//     grant cover every scope and resource it asks for; one more scope, a scope left unticked on the
//     consent screen, a disconnected client or `prompt=consent` goes back to the consent page, and
//     `prompt=none` then gets `consent_required` rather than a code;
//   · a client cannot mark itself to skip consent when it registers.
// The organization an agent acts in is not part of the request: it is the grant the consent screen
// wrote (lib/agents/grant-binding.ts), so it changes only through that screen.
//
// Only boundaries are mocked: the email sender, the DB handle, config, the enterprise plugins, the
// CIMD metadata fetcher (no network) and the live-grant read (`agent_oauth_grants` is the console's
// table, not Better Auth's; `h.grants` stands in for its live rows, keyed by consent id).

import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	db: {} as Record<string, Record<string, unknown>[]>,
	lastCode: null as string | null,
	grants: new Map<string, string[]>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("better-auth/adapters/drizzle", async () => {
	const { memoryAdapter } = await import("better-auth/adapters/memory");
	return { drizzleAdapter: vi.fn(() => memoryAdapter(h.db)) };
});
// tests/setup.ts stubs mcp() for every unit test; this one needs the real authorization server.
vi.mock("@better-auth/mcp", async (importOriginal) => importOriginal<typeof import("@better-auth/mcp")>());
// nextCookies reaches for next/headers, which has no request scope here; it only sets cookies.
vi.mock("better-auth/next-js", () => ({ nextCookies: vi.fn(() => ({ id: "next-cookies" })) }));
// Client ID Metadata Documents fetch over the network; the clients here are registered rows.
vi.mock("@better-auth/cimd", () => ({ cimd: vi.fn(() => ({ id: "cimd" })) }));
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({
	getAuthConfig: vi.fn(() => ({
		secret: "test-secret-test-secret-test-secret-0123",
		baseURL: "https://app.test",
		trustedIpHeader: "cf-connecting-ip",
		providers: {},
	})),
	getGitlabBaseUrl: vi.fn(() => "https://gitlab.example.com"),
	getAuthRateLimit: vi.fn(() => ({ enabled: false })),
	getSignupChallengeConfig: vi.fn(() => null),
}));
vi.mock("@/lib/auth/plugins", () => ({ getAuthPlugins: vi.fn(() => []) }));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/onboarding", () => ({ provisionPrimaryOrg: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));
vi.mock("@/lib/email/auth-email", () => ({
	sendSignInCodeEmail: async (_to: string, code: string) => {
		h.lastCode = code;
	},
}));
vi.mock("@/lib/agents/live-grant-scopes", () => ({
	liveGrantScopesByConsent: vi.fn(async (ids: readonly string[]) => {
		const live = new Map<string, string[]>();
		for (const id of ids) {
			const scopes = h.grants.get(id);
			if (scopes) live.set(id, scopes);
		}
		return live;
	}),
}));
vi.mock("@/lib/email/notify-email", () => ({ sendWelcomeEmail: vi.fn(async () => {}) }));

import { auth, mcpResourceUrl } from "@/lib/auth/index";

const BASE = "https://app.test";
const REDIRECT = "https://client.test/callback";
const EMAIL = "ana@example.com";
const CLIENT = "client-first-party-looking";

/** Every model the adapter is asked for: Better Auth's own, jwt()'s, and the OAuth provider's. */
const MODELS = [
	"user",
	"session",
	"account",
	"verification",
	"jwks",
	"oauthClient",
	"oauthConsent",
	"oauthAccessToken",
	"oauthRefreshToken",
	"oauthResource",
	"oauthClientResource",
	"oauthClientAssertion",
];

/** Calls the auth handler exactly as the catch-all route would. */
function call(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}): Promise<Response> {
	const headers = new Headers({ origin: BASE, "cf-connecting-ip": "203.0.113.7" });
	if (init.cookie) headers.set("cookie", init.cookie);
	if (init.body !== undefined) headers.set("content-type", "application/json");
	return auth.handler(
		new Request(`${BASE}/api/auth${path}`, {
			method: init.method ?? "GET",
			headers,
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
			redirect: "manual",
		}),
	);
}

/** Signs the seeded person in with an emailed code and returns their session cookie. */
async function signIn(): Promise<string> {
	await call("/email-otp/send-verification-otp", { method: "POST", body: { email: EMAIL, type: "sign-in" } });
	const res = await call("/sign-in/email-otp", { method: "POST", body: { email: EMAIL, otp: h.lastCode } });
	expect(res.status).toBe(200);
	const cookie = res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	expect(cookie).not.toBe("");
	return cookie;
}

/** A registered public client, bound to the MCP resource the way registration binds one. */
function seedClient(clientId: string, skipConsent: boolean | null = null): void {
	const now = new Date();
	h.db.oauthClient?.push({
		id: `row-${clientId}`,
		clientId,
		name: "An app",
		disabled: false,
		skipConsent,
		redirectUris: [REDIRECT],
		tokenEndpointAuthMethod: "none",
		grantTypes: ["authorization_code"],
		responseTypes: ["code"],
		createdAt: now,
		updatedAt: now,
	});
	h.db.oauthClientResource?.push({ id: `res-${clientId}`, clientId, resourceId: mcpResourceUrl, createdAt: now });
}

/**
 * A consent record for the signed-in person, as the consent endpoint writes one, and — unless
 * `grant` is null — the live grant the consent screen writes beside it (by default, the agent scopes
 * of `scopes`).
 */
function seedConsent(clientId: string, scopes: string[], grant: string[] | null = scopes.filter((s) => s !== "openid")): void {
	const userId = h.db.user?.[0]?.id;
	const now = new Date();
	const id = `consent-${clientId}`;
	h.db.oauthConsent?.push({ id, clientId, userId, scopes, resources: [mcpResourceUrl], createdAt: now, updatedAt: now });
	if (grant) h.grants.set(id, grant);
}

/** The scopes of the signed-in person's consent rows for `clientId`. */
function consentScopes(clientId: string): unknown[] {
	return (h.db.oauthConsent ?? []).filter((c) => c.clientId === clientId).map((c) => c.scopes);
}

/** Where one authorization request is sent: the consent page, or back to the app (with a code or an error). */
async function authorize(
	cookie: string,
	clientId: string,
	scope: string,
	extra: Record<string, string> = {},
): Promise<{ to: "consent" | "app" | "other"; code: boolean; error: string | null }> {
	const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
	const query = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "s1",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: mcpResourceUrl ?? "",
		...extra,
	});
	const res = await call(`/oauth2/authorize?${query.toString()}`, { cookie });
	const location = res.headers.get("location");
	if (!location) return { to: "other", code: false, error: `status ${res.status}` };
	const url = new URL(location, BASE);
	const to = url.pathname === "/auth/oauth/consent" ? "consent" : `${url.origin}${url.pathname}` === REDIRECT ? "app" : "other";
	return { to, code: url.searchParams.has("code"), error: url.searchParams.get("error") };
}

/** One authorization request, also returning the consent page's signed query when sent there. */
async function authorizeRaw(
	cookie: string,
	clientId: string,
	scope: string,
	extra: Record<string, string> = {},
): Promise<{ to: "consent" | "app" | "other"; code: boolean; error: string | null; query: string }> {
	const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
	const query = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "s1",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: mcpResourceUrl ?? "",
		...extra,
	});
	const res = await call(`/oauth2/authorize?${query.toString()}`, { cookie });
	const location = res.headers.get("location");
	if (!location) return { to: "other", code: false, error: `status ${res.status}`, query: "" };
	const url = new URL(location, BASE);
	const to = url.pathname === "/auth/oauth/consent" ? "consent" : `${url.origin}${url.pathname}` === REDIRECT ? "app" : "other";
	return { to, code: url.searchParams.has("code"), error: url.searchParams.get("error"), query: url.search.slice(1) };
}

/** Answers the consent page's signed `oauthQuery` with Allow for `scope`, through the provider's own endpoint. */
async function consent(cookie: string, oauthQuery: string, scope: string): Promise<{ to: "app" | "other"; code: boolean; error: string | null }> {
	const res = await call("/oauth2/consent", { method: "POST", cookie, body: { accept: true, scope, oauth_query: oauthQuery } });
	const body: unknown = await res.json().catch(() => null);
	const target = typeof body === "object" && body !== null ? Reflect.get(body, "url") : null;
	if (typeof target !== "string") return { to: "other", code: false, error: `status ${res.status}` };
	const url = new URL(target, BASE);
	return {
		to: `${url.origin}${url.pathname}` === REDIRECT ? "app" : "other",
		code: url.searchParams.has("code"),
		error: url.searchParams.get("error"),
	};
}

let cookie = "";

beforeEach(async () => {
	// The provider registers its protected resource (the MCP URL) once, on first use, and does not
	// re-register it; the row is kept across tests so the resource every request names stays known.
	const resources = h.db.oauthResource ?? [];
	for (const key of Object.keys(h.db)) delete h.db[key];
	for (const model of MODELS) h.db[model] = [];
	h.grants.clear();
	h.db.oauthResource = resources;
	h.db.user?.push({ id: "u-ana", email: EMAIL, name: "Ana", emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
	cookie = await signIn();
});

describe("the MCP consent policy (#8082)", () => {
	it("is configured: the MCP resource exists, so the provider is mounted", () => {
		expect(mcpResourceUrl).toBe(`${BASE}/api/mcp`);
	});

	it("sends a first-time client to the consent page, with no prompt parameter", async () => {
		seedClient(CLIENT);
		expect(await authorize(cookie, CLIENT, "openid read")).toEqual({ to: "consent", code: false, error: null });
	});

	it("answers a repeat request for already-consented scopes with a code", async () => {
		seedClient(CLIENT);
		seedConsent(CLIENT, ["openid", "read"]);
		expect(await authorize(cookie, CLIENT, "openid read")).toEqual({ to: "app", code: true, error: null });
	});

	it("goes back to the consent page for a scope the consent does not cover", async () => {
		seedClient(CLIENT);
		seedConsent(CLIENT, ["openid", "read"]);
		expect(await authorize(cookie, CLIENT, "openid read apply")).toEqual({ to: "consent", code: false, error: null });
		// prompt=none cannot turn the missing consent into a code.
		expect(await authorize(cookie, CLIENT, "openid read apply", { prompt: "none" })).toEqual({
			to: "app",
			code: false,
			error: "consent_required",
		});
	});

	it("goes back to the consent page for prompt=consent even when the consent covers the request", async () => {
		seedClient(CLIENT);
		seedConsent(CLIENT, ["openid", "read"]);
		expect(await authorize(cookie, CLIENT, "openid read", { prompt: "consent" })).toEqual({ to: "consent", code: false, error: null });
	});

	it("does not reuse one client's consent for another client", async () => {
		seedClient(CLIENT);
		seedClient("another-client");
		seedConsent(CLIENT, ["openid", "read"]);
		expect(await authorize(cookie, "another-client", "openid read")).toEqual({ to: "consent", code: false, error: null });
	});

	it("goes back to the consent page for a scope the person left unticked, through the real consent endpoint", async () => {
		seedClient(CLIENT);
		const all = "read design plan apply destroy";
		const first = await authorizeRaw(cookie, CLIENT, all);
		expect(first.to).toBe("consent");
		// Allow without Ask to destroy. The endpoint's own follow-up authorize answers with a code
		// although no grant exists yet: the console writes the grant only after the endpoint returns.
		expect(await consent(cookie, first.query, "read design plan apply")).toEqual({ to: "app", code: true, error: null });
		expect(consentScopes(CLIENT)).toEqual([["read", "design", "plan", "apply"]]);
		const consentId = String(h.db.oauthConsent?.[0]?.id);
		h.grants.set(consentId, ["read", "design", "plan", "apply"]);
		// The same request again, all five: destroy was never granted.
		expect((await authorizeRaw(cookie, CLIENT, all)).to).toBe("consent");
		// The four that were granted are still answered without the screen.
		expect(await authorize(cookie, CLIENT, "read design plan apply")).toEqual({ to: "app", code: true, error: null });
	});

	it("goes back to the consent page for a scope the consent records but the live grant does not hold", async () => {
		seedClient(CLIENT);
		seedConsent(CLIENT, ["read", "design", "plan", "apply", "destroy"], ["read", "design", "plan", "apply"]);
		expect(await authorize(cookie, CLIENT, "read design plan apply destroy")).toEqual({ to: "consent", code: false, error: null });
		expect(consentScopes(CLIENT)).toEqual([["read", "design", "plan", "apply"]]);
		expect(await authorize(cookie, CLIENT, "read destroy", { prompt: "none" })).toEqual({ to: "app", code: false, error: "consent_required" });
	});

	it("after a disconnect, answers no request from the old consent, and a fresh consent connects again", async () => {
		seedClient(CLIENT);
		seedConsent(CLIENT, ["openid", "read", "plan"]);
		expect((await authorizeRaw(cookie, CLIENT, "openid read plan")).code).toBe(true);
		// Disconnect: the grant is revoked. Even with the consent row still listing every scope (a
		// row the disconnect did not reach), the provider cannot answer from it.
		h.grants.clear();
		expect(await authorize(cookie, CLIENT, "openid read plan", { prompt: "none" })).toEqual({ to: "app", code: false, error: "consent_required" });
		expect(consentScopes(CLIENT)).toEqual([[]]);
		const again = await authorizeRaw(cookie, CLIENT, "openid read plan");
		expect(again.to).toBe("consent");
		expect(await consent(cookie, again.query, "openid read")).toEqual({ to: "app", code: true, error: null });
	});

	it("answers no request from a consent that never had a grant", async () => {
		seedClient(CLIENT);
		seedConsent(CLIENT, ["openid", "read"], null);
		expect(await authorize(cookie, CLIENT, "openid read")).toEqual({ to: "consent", code: false, error: null });
	});

	it("does not let a client register itself as one that skips consent", async () => {
		const res = await call("/oauth2/register", {
			method: "POST",
			cookie,
			body: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", skip_consent: true },
		});
		// Refused by the endpoint's own validation, not missing: a 404 here would mean the provider
		// is not mounted and the test proved nothing.
		expect(res.status).toBe(400);
		expect(h.db.oauthClient?.some((c) => c.skipConsent === true)).toBe(false);
	});

	it("does not serve the admin client endpoints, which can set skip_consent, over HTTP", async () => {
		// The provider IS mounted (its discovery answers), so the 404s below are the admin endpoints'.
		expect((await call("/.well-known/openid-configuration")).status).not.toBe(404);
		for (const path of ["/admin/oauth2/create-client", "/admin/oauth2/update-client"]) {
			const res = await call(path, { method: path.endsWith("create-client") ? "POST" : "PATCH", cookie, body: { redirect_uris: [REDIRECT], skip_consent: true } });
			expect(res.status).toBe(404);
		}
		expect(h.db.oauthClient).toHaveLength(0);
	});
});
