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

// ── Bitbucket's identity (2026-12-25, after the redirect_uri fix) ─────────────────────────────────
// `/2.0/user` carries `uuid`, never `id`, and no email. Better Auth keys a plain OAuth account on
// `profile.id`, so the default user-info fetch failed every Bitbucket link with
// `unable_to_get_user_info` and the connector stayed "Not connected". These run the whole round trip
// with Bitbucket's real response shapes.

const BB_USER = {
	type: "user",
	uuid: "{0f7c1d2e-1111-2222-3333-444455556666}",
	account_id: "557058:abcdef",
	username: "ada-bb",
	display_name: "Ada Lovelace",
	links: { avatar: { href: "https://avatar.example/ada.png" } },
};

/** Answers the provider endpoints the round trip calls; `emails` is `/2.0/user/emails`'s answer. */
function stubProviders(emails: Response): void {
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = request.url.split("?")[0];
		if (url === "https://gitlab.example.com/oauth/token" || url === "https://bitbucket.org/site/oauth2/access_token") {
			return Response.json({ access_token: "provider-token", token_type: "bearer", expires_in: 3600 });
		}
		if (url === "https://gitlab.example.com/api/v4/user") {
			return Response.json({ id: 42, email: "ada@login.example", name: "Ada", username: "ada" });
		}
		if (url === "https://api.bitbucket.org/2.0/user") return Response.json(BB_USER);
		if (url === "https://api.bitbucket.org/2.0/user/emails") return emails.clone();
		return new Response("unexpected", { status: 500 });
	});
}

/** A browser's cookie jar after `responses` in order: a later Set-Cookie replaces an earlier one. */
function jarOf(...responses: Response[]): string {
	const jar = new Map<string, string>();
	for (const res of responses) {
		for (const line of res.headers.getSetCookie()) {
			const pair = line.split(";")[0] ?? "";
			const name = pair.split("=")[0] ?? "";
			if (/max-age=0/i.test(line)) jar.delete(name);
			else jar.set(name, pair);
		}
	}
	return [...jar.values()].join("; ");
}

/** Sends the provider's redirect back to the registered callback for `id`. */
async function returnFrom(id: string, authorizeURL: URL, cookie: string): Promise<Response> {
	const state = authorizeURL.searchParams.get("state") ?? "";
	return GET(
		new Request(`https://app.test/api/auth/oauth2/callback/${id}?code=the-code&state=${encodeURIComponent(state)}`, {
			headers: { ...HEADERS, cookie },
		}),
	);
}

/**
 * Seeds an existing console user with `email`, optionally with a GitLab sign-in. Creating a user
 * runs the console's sign-up hooks (profiles, org provisioning), which are not what these tests
 * are about, so the person already exists.
 */
function seedUser(email: string, withGitlab: boolean): void {
	const now = new Date();
	h.db.user?.push({ id: "u-ada", email, emailVerified: true, name: "Ada", createdAt: now, updatedAt: now });
	if (withGitlab) {
		h.db.account?.push({
			id: "a-gitlab",
			userId: "u-ada",
			providerId: "gitlab",
			accountId: "42",
			createdAt: now,
			updatedAt: now,
		});
	}
}

describe("Bitbucket account identity", () => {
	// Storing a provider's tokens seals them (lib/auth/oauth-token-crypto.ts), which needs a key.
	beforeEach(() => {
		vi.stubEnv("ALETHIA_CRED_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("signs in with Bitbucket, keying the account on its uuid and taking the address from /user/emails", async () => {
		// The address is how Better Auth finds this person (a trusted provider, a confirmed address).
		seedUser("ada@bb.example", false);
		stubProviders(Response.json({ values: [{ email: "ada@bb.example", is_primary: true, is_confirmed: true }] }));
		const { url, cookie } = await startSignIn("bitbucket");

		const res = await returnFrom("bitbucket", url, cookie);

		expect(res.headers.get("location")).toBe("/dashboard");
		const accounts = h.db.account ?? [];
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.providerId).toBe("bitbucket");
		expect(accounts[0]?.accountId).toBe(BB_USER.uuid);
		expect(h.db.user?.[0]?.email).toBe("ada@bb.example");
	});

	it("links Bitbucket to a signed-in user even when the token may not read addresses", async () => {
		stubProviders(Response.json({ error: { message: "forbidden" } }, { status: 403 }));
		// Signed in with GitLab first, as a person on the console would be.
		seedUser("ada@login.example", true);
		const gitlab = await startSignIn("gitlab");
		const signedIn = await returnFrom("gitlab", gitlab.url, gitlab.cookie);
		expect(signedIn.headers.get("location")).toBe("/dashboard");
		const session = jarOf(signedIn);

		const connectors = "https://app.test/acme/~/connectors";
		const linkRes = await auth.handler(
			new Request("https://app.test/api/auth/link-social", {
				method: "POST",
				headers: { ...HEADERS, "content-type": "application/json", cookie: session },
				body: JSON.stringify({
					provider: "bitbucket",
					callbackURL: connectors,
					errorCallbackURL: `${connectors}?link_error=bitbucket`,
				}),
			}),
		);
		expect(linkRes.status).toBe(200);
		const body: unknown = await linkRes.json();
		const linkURL = typeof body === "object" && body !== null ? Reflect.get(body, "url") : undefined;
		if (typeof linkURL !== "string") throw new Error(`link answered no url: ${JSON.stringify(body)}`);

		const res = await returnFrom("bitbucket", new URL(linkURL), jarOf(signedIn, linkRes));

		expect(res.headers.get("location")).toBe(connectors);
		const bitbucket = (h.db.account ?? []).filter((a) => a.providerId === "bitbucket");
		expect(bitbucket).toHaveLength(1);
		expect(bitbucket[0]?.accountId).toBe(BB_USER.uuid);
		expect(bitbucket[0]?.userId).toBe("u-ada");
	});
});
