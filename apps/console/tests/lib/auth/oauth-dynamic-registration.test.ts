// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Dynamic Client Registration on the MCP authorization server (#8777).
//
// This runs the REAL request pipeline: lib/auth/index.ts as built, the installed better-auth,
// @better-auth/mcp and @better-auth/cimd, and the registration policy (lib/auth/dcr-policy.ts),
// against an in-memory adapter, driven through `auth.handler` with real Requests the way the
// catch-all route is. The rate limit is the production policy (getAuthRateLimit) with its store
// swapped for memory.
//
// Pinned here:
//   · discovery advertises `registration_endpoint` in both authorization-server documents, and
//     still advertises Client ID Metadata Documents with the public-client method `none`;
//   · a public client with an https redirect URI registers without signing in and gets no secret;
//     an omitted auth method is registered as `none`; a loopback http redirect registers as native;
//   · a confidential client, a non-https redirect, an unknown scope, the client_credentials grant
//     and a backchannel logout URI are refused;
//   · a registered client then goes through PKCE and the consent screen like any other;
//   · registration is rate-limited per IP;
//   · a Client ID Metadata Document client still reaches the consent screen.
//
// Only boundaries are mocked: the email sender, the DB handle, config, the enterprise plugins and
// the CIMD metadata transport (no network).

import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	db: {} as Record<string, Record<string, unknown>[]>,
	lastCode: null as string | null,
	fetchMetadata: vi.fn<(input: RequestInfo | URL) => Promise<Response>>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("better-auth/adapters/drizzle", async () => {
	const { memoryAdapter } = await import("better-auth/adapters/memory");
	return { drizzleAdapter: vi.fn(() => memoryAdapter(h.db)) };
});
// tests/setup.ts stubs mcp() and cimd() for every unit test; this one needs the real ones.
vi.mock("@better-auth/mcp", async (importOriginal) => importOriginal<typeof import("@better-auth/mcp")>());
vi.mock("@better-auth/cimd", async (importOriginal) => importOriginal<typeof import("@better-auth/cimd")>());
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: h.fetchMetadata }));
vi.mock("better-auth/next-js", () => ({ nextCookies: vi.fn(() => ({ id: "next-cookies" })) }));
vi.mock("@/lib/config/auth", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/config/auth")>();
	return {
		getAuthConfig: vi.fn(() => ({
			secret: "test-secret-test-secret-test-secret-0123",
			baseURL: "https://app.test",
			trustedIpHeader: "cf-connecting-ip",
			providers: {},
		})),
		getGitlabBaseUrl: vi.fn(() => "https://gitlab.example.com"),
		// The production limits, held in memory instead of the rate_limit table.
		getAuthRateLimit: vi.fn(() => ({ ...real.getAuthRateLimit(), enabled: true, storage: "memory" })),
		getSignupChallengeConfig: vi.fn(() => null),
	};
});
vi.mock("@/lib/auth/plugins", () => ({ getAuthPlugins: vi.fn(() => []) }));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/onboarding", () => ({ provisionPrimaryOrg: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));
// The email step's per-address limits (lib/auth/email-step-guard.ts), counted in memory.
vi.mock("@/lib/rate-limit", async () =>
	(await import("@/tests/fixtures/memory-rate-limit")).memoryRateLimitModule(),
);
vi.mock("@/lib/email/auth-email", () => ({
	sendSignInCodeEmail: async (_to: string, code: string) => {
		h.lastCode = code;
	},
}));
vi.mock("@/lib/email/notify-email", () => ({ sendWelcomeEmail: vi.fn(async () => {}) }));

import { auth, mcpResourceUrl } from "@/lib/auth/index";
import { getAuthRateLimit } from "@/lib/config/auth";

const BASE = "https://app.test";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const EMAIL = "ana@example.com";
const CIMD_CLIENT = "https://agent.example/oauth/client.json";
const CIMD_REDIRECT = "https://agent.example/callback";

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

/** Each test calls from its own address, so the per-IP limits of one test never reach another. */
let ipCounter = 0;
let ip = "";

/** Calls the auth handler exactly as the catch-all route would. */
function call(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}): Promise<Response> {
	const headers = new Headers({ origin: BASE, "cf-connecting-ip": ip });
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

/** Registers a client the way an MCP client does: unauthenticated, JSON body. */
async function register(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await call("/oauth2/register", { method: "POST", body });
	const json: Record<string, unknown> = await res.json().catch(() => ({}));
	return { status: res.status, json };
}

/** Signs the seeded person in with an emailed code and returns their session cookie. */
async function signIn(): Promise<string> {
	await call("/email-otp/send-verification-otp", { method: "POST", body: { email: EMAIL, type: "sign-in" } });
	const res = await call("/sign-in/email-otp", { method: "POST", body: { email: EMAIL, otp: h.lastCode } });
	expect(res.status).toBe(200);
	return res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

/** Where one authorization request is sent: the consent page, back to the app, or elsewhere. */
async function authorize(
	cookie: string,
	clientId: string,
	redirectUri: string,
	opts: { pkce: boolean },
): Promise<{ to: "consent" | "app" | "other"; error: string | null }> {
	const query = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirectUri,
		scope: "openid read",
		state: "s1",
		resource: mcpResourceUrl ?? "",
	});
	if (opts.pkce) {
		query.set("code_challenge", createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"));
		query.set("code_challenge_method", "S256");
	}
	const res = await call(`/oauth2/authorize?${query.toString()}`, { cookie });
	const location = res.headers.get("location");
	if (!location) return { to: "other", error: `status ${res.status}` };
	const url = new URL(location, BASE);
	const to = url.pathname === "/auth/oauth/consent" ? "consent" : `${url.origin}${url.pathname}` === redirectUri ? "app" : "other";
	return { to, error: url.searchParams.get("error") };
}

/** What claude.ai's connector sends: a public client with its one hosted callback. */
const claudeLike = {
	client_name: "Claude",
	client_uri: "https://claude.ai",
	redirect_uris: [CLAUDE_CALLBACK],
	grant_types: ["authorization_code", "refresh_token"],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
	scope: "openid profile email offline_access read design plan apply destroy",
};

beforeEach(() => {
	const resources = h.db.oauthResource ?? [];
	for (const key of Object.keys(h.db)) delete h.db[key];
	for (const model of MODELS) h.db[model] = [];
	h.db.oauthResource = resources;
	h.db.user?.push({ id: "u-ana", email: EMAIL, name: "Ana", emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
	ipCounter += 1;
	ip = `203.0.113.${ipCounter}`;
	h.fetchMetadata.mockReset();
});

describe("discovery (#8777)", () => {
	it("advertises registration_endpoint in both authorization-server documents, beside CIMD", async () => {
		for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
			const res = await call(path);
			expect(res.status).toBe(200);
			const doc = await res.json();
			expect(doc.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
			expect(doc.client_id_metadata_document_supported).toBe(true);
			expect(doc.token_endpoint_auth_methods_supported).toContain("none");
			expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
		}
	});
});

describe("dynamic client registration (#8777)", () => {
	it("registers a public client without a session and returns no secret", async () => {
		const { status, json } = await register(claudeLike);
		expect(status).toBe(201);
		expect(typeof json.client_id).toBe("string");
		expect(json.client_secret).toBeUndefined();
		expect(json.token_endpoint_auth_method).toBe("none");
		expect(json.client_name).toBe("Claude");
		expect(json.redirect_uris).toEqual([CLAUDE_CALLBACK]);
		// The name and link the consent screen shows are stored with the client.
		const row = h.db.oauthClient?.find((c) => c.clientId === json.client_id);
		expect(row?.name).toBe("Claude");
		expect(row?.uri).toBe("https://claude.ai");
		expect(row?.clientSecret ?? null).toBeNull();
	});

	it("registers a client that omits the auth method as a public client", async () => {
		const { status, json } = await register({ client_name: "An app", redirect_uris: ["https://app.example/cb"] });
		expect(status).toBe(201);
		expect(json.token_endpoint_auth_method).toBe("none");
		expect(json.client_secret).toBeUndefined();
	});

	it("registers a native client with a loopback http redirect", async () => {
		const { status, json } = await register({ client_name: "CLI", redirect_uris: ["http://127.0.0.1:33418/callback"], token_endpoint_auth_method: "none" });
		expect(status).toBe(201);
		expect(json.application_type).toBe("native");
	});

	it("refuses a confidential client", async () => {
		for (const method of ["client_secret_basic", "client_secret_post", "private_key_jwt"]) {
			const { status, json } = await register({ ...claudeLike, token_endpoint_auth_method: method });
			expect(status).toBe(400);
			expect(json.error).toBe("invalid_client_metadata");
		}
		expect(h.db.oauthClient).toHaveLength(0);
	});

	it("refuses a redirect URI that is neither https nor loopback http", async () => {
		// `com.example.app:/callback` is a private-use scheme the provider itself would accept for a
		// native client (RFC 8252 §7.1); the registration policy refuses it.
		for (const uri of ["http://evil.example/cb", "com.example.app:/callback", "myapp://callback", "javascript:alert(1)"]) {
			const { status, json } = await register({ ...claudeLike, redirect_uris: [uri] });
			expect(status).toBe(400);
			expect(json.error).toBe("invalid_redirect_uri");
		}
		expect(h.db.oauthClient).toHaveLength(0);
	});

	it("refuses a scope the server does not declare", async () => {
		const { status, json } = await register({ ...claudeLike, scope: "read admin" });
		expect(status).toBe(400);
		expect(json.error).toBe("invalid_scope");
		expect(h.db.oauthClient).toHaveLength(0);
	});

	it("refuses the client_credentials grant and server-side callbacks", async () => {
		const grant = await register({ ...claudeLike, grant_types: ["authorization_code", "client_credentials"] });
		expect(grant.status).toBe(400);
		const logout = await register({ ...claudeLike, backchannel_logout_uri: "https://agent.example/logout" });
		expect(logout.status).toBe(400);
		expect(h.db.oauthClient).toHaveLength(0);
	});

	it("puts a registered client through PKCE and the consent screen", async () => {
		const { json } = await register(claudeLike);
		const clientId = String(json.client_id);
		const cookie = await signIn();
		expect(await authorize(cookie, clientId, CLAUDE_CALLBACK, { pkce: true })).toEqual({ to: "consent", error: null });
		// A public client without PKCE is sent back with an error, never to consent or with a code.
		expect(await authorize(cookie, clientId, CLAUDE_CALLBACK, { pkce: false })).toEqual({ to: "app", error: "invalid_request" });
	});

	it("rate-limits registration per IP", async () => {
		const limit = getAuthRateLimit().customRules?.["/oauth2/register"];
		const max = limit && typeof limit === "object" ? limit.max : 0;
		expect(max).toBeGreaterThan(0);
		for (let i = 0; i < max; i += 1) expect((await register(claudeLike)).status).toBe(201);
		expect((await register(claudeLike)).status).toBe(429);
		// Another address is not affected.
		ip = "198.51.100.1";
		expect((await register(claudeLike)).status).toBe(201);
	});
});

describe("Client ID Metadata Documents still work (#8777)", () => {
	it("sends a CIMD client to the consent screen without any registration call", async () => {
		h.fetchMetadata.mockImplementation(async () =>
			Response.json(
				{
					client_id: CIMD_CLIENT,
					client_name: "Agent",
					redirect_uris: [CIMD_REDIRECT],
					grant_types: ["authorization_code"],
					response_types: ["code"],
					token_endpoint_auth_method: "none",
				},
				{ headers: { "cache-control": "max-age=300" } },
			),
		);
		const cookie = await signIn();
		expect(await authorize(cookie, CIMD_CLIENT, CIMD_REDIRECT, { pkce: true })).toEqual({ to: "consent", error: null });
		expect(h.fetchMetadata).toHaveBeenCalled();
	});
});
