// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Every sign-in records how it signed in (EDN-S4b; editions identity spec §3.2): the session
// create hook in lib/auth/index.ts stamps `signInMethod`, `signInProvider` and `ssoProviderId`.
//
// The email-code case runs the REAL Better Auth pipeline against an in-memory adapter, through
// `auth.handler`, the way the catch-all route does. That is what proves the two facts the record
// rests on: the hook is handed the endpoint's route pattern, and the adapter keeps the fields (it
// drops any field the auth schema does not declare, so a record without `session.additionalFields`
// would vanish silently). The OAuth, passkey and SSO paths cannot be driven without a provider, so
// they are asked of `sessionSignInRecord` with the context Better Auth hands the hook on them.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	send: vi.fn<(to: string, code: string) => Promise<void>>(async () => {}),
	db: {} as Record<string, Record<string, unknown>[]>,
	/** The `sso_provider` rows the provider lookup answers with. */
	ssoRows: [] as { id: string }[],
	/** The provider ids the lookup was asked for. */
	ssoLookups: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("better-auth/adapters/drizzle", async () => {
	const { memoryAdapter } = await import("better-auth/adapters/memory");
	return { drizzleAdapter: vi.fn(() => memoryAdapter(h.db)) };
});
vi.mock("better-auth/next-js", () => ({ nextCookies: vi.fn(() => ({ id: "next-cookies" })) }));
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
vi.mock("@/lib/release-emails/auto-subscribe", () => ({
	subscribeAccountByDefault: vi.fn(),
	subscribeOnSignIn: vi.fn(),
}));
// The one query the record makes: `sso_provider.id` by `provider_id`.
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(() => ({
		select: () => ({
			from: () => ({
				where: (condition: unknown) => {
					h.ssoLookups.push(condition);
					return { limit: async () => h.ssoRows };
				},
			}),
		}),
	})),
}));
vi.mock("@/lib/email/auth-email", () => ({
	sendSignInCodeEmail: (to: string, code: string) => h.send(to, code),
}));
vi.mock("@/lib/email/notify-email", () => ({ sendWelcomeEmail: vi.fn(async () => {}) }));

import { auth, sessionSignInRecord, signInPathOf } from "@/lib/auth/index";

const EMAIL = "member@example.com";
const PROVIDER_ROW = "6f1c3a52-6a51-4a8e-9d55-3c0f8e1b2a77";

/** POSTs a JSON body to an auth route exactly as the browser's auth client does. */
function post(path: string, body: Record<string, string>): Promise<Response> {
	return auth.handler(
		new Request(`https://app.test/api/auth${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://app.test",
				"cf-connecting-ip": "203.0.113.7",
			},
			body: JSON.stringify(body),
		}),
	);
}

beforeEach(() => {
	for (const key of Object.keys(h.db)) delete h.db[key];
	Object.assign(h.db, {
		user: [
			{
				id: "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10",
				email: EMAIL,
				name: "Member",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		],
		session: [],
		account: [],
		verification: [],
	});
	h.send.mockReset();
	h.send.mockResolvedValue(undefined);
	h.ssoRows = [];
	h.ssoLookups = [];
});

describe("an email-code sign-in, through the real pipeline", () => {
	it("records email_otp on the session it creates", async () => {
		expect((await post("/email-otp/send-verification-otp", { email: EMAIL, type: "sign-in" })).status).toBe(200);
		const otp = h.send.mock.calls[0]?.[1];
		expect(otp).toMatch(/^\d{6}$/);

		const res = await post("/sign-in/email-otp", { email: EMAIL, otp: otp ?? "" });

		expect(res.status).toBe(200);
		expect(h.db.session).toHaveLength(1);
		expect(h.db.session[0]).toMatchObject({
			signInMethod: "email_otp",
			signInProvider: null,
			ssoProviderId: null,
		});
	});

	it("ignores a client that tries to set the record itself", async () => {
		await post("/email-otp/send-verification-otp", { email: EMAIL, type: "sign-in" });
		const otp = h.send.mock.calls[0]?.[1] ?? "";

		await post("/sign-in/email-otp", {
			email: EMAIL,
			otp,
			signInMethod: "sso",
			ssoProviderId: PROVIDER_ROW,
		});

		expect(h.db.session[0]).toMatchObject({ signInMethod: "email_otp", ssoProviderId: null });
	});
});

describe("the record for each sign-in path", () => {
	it("records the OAuth provider from the shared callback", async () => {
		for (const id of ["github", "google", "gitlab", "bitbucket"]) {
			expect(await sessionSignInRecord({ path: "/callback/:id", params: { id } })).toEqual({
				signInMethod: "social",
				signInProvider: id,
				ssoProviderId: null,
			});
		}
	});

	it("records an ID-token sign-in by the provider in its body", async () => {
		expect(await sessionSignInRecord({ path: "/sign-in/social", body: { provider: "google", idToken: {} } })).toEqual({
			signInMethod: "social",
			signInProvider: "google",
			ssoProviderId: null,
		});
	});

	it("records a passkey sign-in", async () => {
		expect(await sessionSignInRecord({ path: "/passkey/verify-authentication" })).toEqual({
			signInMethod: "passkey",
			signInProvider: null,
			ssoProviderId: null,
		});
	});

	it("records an SSO sign-in with the provider's row id, over OIDC and SAML", async () => {
		h.ssoRows = [{ id: PROVIDER_ROW }];
		for (const path of ["/sso/callback/:providerId", "/sso/saml2/sp/acs/:providerId"]) {
			expect(await sessionSignInRecord({ path, params: { providerId: "acme-okta" } })).toEqual({
				signInMethod: "sso",
				signInProvider: null,
				ssoProviderId: PROVIDER_ROW,
			});
		}
		expect(h.ssoLookups).toHaveLength(2);
	});

	it("records sso with no provider when the provider has no row", async () => {
		expect(await sessionSignInRecord({ path: "/sso/callback/:providerId", params: { providerId: "gone" } })).toEqual({
			signInMethod: "sso",
			signInProvider: null,
			ssoProviderId: null,
		});
	});

	it("records sso with no provider for the shared callback, without a lookup", async () => {
		expect(await sessionSignInRecord({ path: "/sso/callback", params: {} })).toEqual({
			signInMethod: "sso",
			signInProvider: null,
			ssoProviderId: null,
		});
		expect(h.ssoLookups).toHaveLength(0);
	});

	it("records nothing for a path that is not a sign-in, or for no context", async () => {
		expect(await sessionSignInRecord({ path: "/organization/set-active" })).toBeNull();
		expect(await sessionSignInRecord(null)).toBeNull();
		expect(signInPathOf(undefined)).toBeNull();
	});
});
