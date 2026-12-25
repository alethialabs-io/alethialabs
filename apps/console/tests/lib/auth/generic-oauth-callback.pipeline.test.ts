// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// GitLab and Bitbucket, end to end through the REAL Better Auth pipeline: the authorize URL the
// console hands the browser names the registered `/api/auth/oauth2/callback/<id>` as redirect_uri,
// the provider's redirect back to that address is served (app/api/auth/oauth2/callback/[providerId]),
// and the token exchange sends the SAME redirect_uri — a provider refuses the code otherwise.
// Production broke on 2026-12-25 because Better Auth 1.7 sent `/api/auth/callback/<id>`, which no
// registered OAuth app allows. tests/lib/auth/index.test.ts mocks betterAuth and cannot see that.
//
// Only the boundaries are mocked, as in sign-in-code-send-failure.test.ts: DB (in memory), config,
// email, and the plugins this flow does not touch. The provider is a stubbed `fetch`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	db: {} as Record<string, Record<string, unknown>[]>,
}));

vi.mock("server-only", () => ({}));
vi.mock("better-auth/adapters/drizzle", async () => {
	const { memoryAdapter } = await import("better-auth/adapters/memory");
	return { drizzleAdapter: vi.fn(() => memoryAdapter(h.db)) };
});
vi.mock("better-auth/next-js", () => ({ nextCookies: vi.fn(() => ({ id: "next-cookies" })) }));
vi.mock("@better-auth/mcp", () => ({ mcp: vi.fn(() => ({ id: "mcp" })) }));
vi.mock("@better-auth/cimd", () => ({ cimd: vi.fn(() => ({ id: "cimd" })) }));
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({
	getAuthConfig: vi.fn(() => ({
		secret: "test-secret-test-secret-test-secret-0123",
		baseURL: "https://app.test",
		trustedIpHeader: "cf-connecting-ip",
		providers: {
			gitlab: { clientId: "gl-id", clientSecret: "gl-sec" },
			bitbucket: { clientId: "bb-id", clientSecret: "bb-sec" },
		},
	})),
	getGitlabBaseUrl: vi.fn(() => "https://gitlab.example.com"),
	getAuthRateLimit: vi.fn(() => ({ enabled: false })),
	getSignupChallengeConfig: vi.fn(() => null),
}));
vi.mock("@/lib/auth/plugins", () => ({ getAuthPlugins: vi.fn(() => []) }));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/onboarding", () => ({ provisionPrimaryOrg: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));
vi.mock("@/lib/email/auth-email", () => ({ sendSignInCodeEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/email/notify-email", () => ({ sendWelcomeEmail: vi.fn(async () => {}) }));

import { GET } from "@/app/api/auth/oauth2/callback/[providerId]/route";
import { auth } from "@/lib/auth/index";

const PROVIDERS = [
	{ id: "gitlab", authorize: "https://gitlab.example.com/oauth/authorize", token: "https://gitlab.example.com/oauth/token" },
	{ id: "bitbucket", authorize: "https://bitbucket.org/site/oauth2/authorize", token: "https://bitbucket.org/site/oauth2/access_token" },
] as const;

const HEADERS = { origin: "https://app.test", "cf-connecting-ip": "203.0.113.7" };

/** Starts a sign-in with `provider` the way the browser's auth client does. */
async function startSignIn(provider: string): Promise<{ url: URL; cookie: string }> {
	const res = await auth.handler(
		new Request("https://app.test/api/auth/sign-in/social", {
			method: "POST",
			headers: { ...HEADERS, "content-type": "application/json" },
			body: JSON.stringify({ provider, callbackURL: "/dashboard" }),
		}),
	);
	expect(res.status).toBe(200);
	const body: unknown = await res.json();
	const url = typeof body === "object" && body !== null ? Reflect.get(body, "url") : undefined;
	if (typeof url !== "string") throw new Error(`sign-in answered no url: ${JSON.stringify(body)}`);
	const cookie = res.headers
		.getSetCookie()
		.map((line) => line.split(";")[0])
		.join("; ");
	return { url: new URL(url), cookie };
}

beforeEach(() => {
	for (const key of Object.keys(h.db)) delete h.db[key];
	Object.assign(h.db, { user: [], session: [], account: [], verification: [] });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe.each(PROVIDERS)("$id OAuth callback", ({ id, authorize, token }) => {
	const registered = `https://app.test/api/auth/oauth2/callback/${id}`;

	it("sends the registered oauth2 callback as redirect_uri on the authorize request", async () => {
		const { url } = await startSignIn(id);
		expect(`${url.origin}${url.pathname}`).toBe(authorize);
		expect(url.searchParams.get("redirect_uri")).toBe(registered);
	});

	it("serves the redirect back at the registered address and exchanges the code with the same redirect_uri", async () => {
		const { url, cookie } = await startSignIn(id);
		const state = url.searchParams.get("state");
		expect(state).toBeTruthy();

		const tokenRequests: URLSearchParams[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			if (request.url === token) {
				tokenRequests.push(new URLSearchParams(await request.text()));
			}
			// The provider refuses; the exchange already happened, which is all this test reads.
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		});

		const res = await GET(
			new Request(`${registered}?code=the-code&state=${encodeURIComponent(state ?? "")}`, {
				headers: { ...HEADERS, cookie },
			}),
		);

		// Better Auth answered (a redirect), not the catch-all's 404 for an unknown path.
		expect(res.status).toBe(302);
		expect(tokenRequests).toHaveLength(1);
		expect(tokenRequests[0]?.get("code")).toBe("the-code");
		expect(tokenRequests[0]?.get("redirect_uri")).toBe(registered);
	});
});
