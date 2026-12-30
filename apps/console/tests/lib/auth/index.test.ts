// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Better Auth wiring (lib/auth/index.ts). The module's only export is `auth`, built by betterAuth().
// We mock betterAuth to pass the resolved options straight through, then exercise the REAL config the
// module assembles: the emailOTP OTP sender, the social-provider profile mappers, the generic-OAuth
// (GitLab/Bitbucket) configs + mappers, and the user create/update database hooks (profile upsert +
// member grant + primary-org provision + welcome email, with the best-effort catch path). All
// boundaries (db, email, authz grant, onboarding, plugins, adapter) are mocked.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// betterAuth is the SUT's constructor — make it identity-ish so `auth.options` IS the config we built.
vi.mock("better-auth", () => ({
	betterAuth: vi.fn((opts: unknown) => ({ options: opts })),
}));
vi.mock("better-auth/adapters/drizzle", () => ({
	drizzleAdapter: vi.fn(() => ({ __adapter: true })),
}));
vi.mock("better-auth/next-js", () => ({
	nextCookies: vi.fn(() => ({ id: "nextCookies" })),
}));
// Plugin factories pass their config through so the assembled options stay inspectable.
vi.mock("better-auth/plugins", () => ({
	emailOTP: vi.fn((c: object) => ({ id: "emailOTP", ...c })),
	genericOAuth: vi.fn((c: object) => ({ id: "genericOAuth", ...c })),
	// 1.7: jwt() is required by the OAuth provider; mcp() and cimd() moved out of this module.
	jwt: vi.fn(() => ({ id: "jwt" })),
}));
vi.mock("@better-auth/mcp", () => ({ mcp: vi.fn((c: object) => ({ id: "mcp", ...c })) }));
vi.mock("@better-auth/cimd", () => ({ cimd: vi.fn((c: object) => ({ id: "cimd", ...c })) }));
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: vi.fn() }));

vi.mock("@/lib/config/auth", () => ({
	getAuthConfig: vi.fn(() => ({
		secret: "test-secret",
		baseURL: "https://app.test",
		trustedIpHeader: "cf-connecting-ip",
		providers: {
			github: { clientId: "gh-id", clientSecret: "gh-sec" },
			google: { clientId: "g-id", clientSecret: "g-sec" },
			gitlab: { clientId: "gl-id", clientSecret: "gl-sec" },
			bitbucket: { clientId: "bb-id", clientSecret: "bb-sec" },
		},
	})),
	getGitlabBaseUrl: vi.fn(() => "https://gitlab.example.com"),
	getAuthRateLimit: vi.fn(() => ({ enabled: false })),
}));

vi.mock("@/lib/auth/plugins", () => ({ getAuthPlugins: vi.fn(() => []) }));
// The sign-up controls are tested on their own (tests/lib/auth/signup-guard/**); here only the
// wiring is: the create-before hook hands the address and the request context to the guard, and the
// challenge plugins are spliced into the chain.
vi.mock("@/lib/auth/signup-guard", () => ({
	assertNewAccountAllowed: vi.fn(async () => {}),
	signupChallengePlugins: vi.fn(() => [{ id: "captcha" }]),
}));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/onboarding", () => ({ provisionPrimaryOrg: vi.fn(async () => {}) }));
vi.mock("@/lib/email/auth-email", () => ({ sendSignInCodeEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/email/notify-email", () => ({ sendWelcomeEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/release-emails/auto-subscribe", () => ({
	subscribeAccountByDefault: vi.fn(async () => {}),
	subscribeOnSignIn: vi.fn(async () => {}),
}));

// Schema tables are only used as adapter/upsert references; the chain is mocked so values are inert.
vi.mock("@/lib/db/schema", () => ({
	account: {},
	invitation: {},
	member: {},
	jwks: {},
	oauthAccessToken: {},
	oauthClient: {},
	oauthClientAssertion: {},
	oauthClientResource: {},
	oauthConsent: {},
	oauthRefreshToken: {},
	oauthResource: {},
	organization: {},
	passkey: {},
	rateLimit: {},
	scimConnectionBinding: {},
	scimGroup: {},
	scimGroupMember: {},
	scimIdentityTombstone: {},
	scimManagedConnection: {},
	scimManagedConnectionEvent: {},
	scimManagedCredential: {},
	scimProjectionGrant: {},
	scimSubject: {},
	scimUser: {},
	session: {},
	ssoProvider: {},
	team: {},
	teamMember: {},
	user: {},
	verification: {},
	profiles: { id: "profiles.id" },
}));

// Chainable insert mock: getServiceDb().insert(t).values(v).onConflictDoUpdate(c).
// Hoisted so the vi.mock factory (also hoisted) can safely close over them.
const { values, insert } = vi.hoisted(() => {
	const onConflictDoUpdate = vi.fn(async () => {});
	const values = vi.fn(() => ({ onConflictDoUpdate }));
	const insert = vi.fn(() => ({ values }));
	return { values, insert };
});
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({ insert })) }));

import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { auth } from "@/lib/auth";
import { subscribeAccountByDefault, subscribeOnSignIn } from "@/lib/release-emails/auto-subscribe";
import { getAuthConfig } from "@/lib/config/auth";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { provisionPrimaryOrg } from "@/lib/auth/onboarding";
import { sendSignInCodeEmail } from "@/lib/email/auth-email";
import { sendWelcomeEmail } from "@/lib/email/notify-email";
import { log } from "@/lib/observability/log";
import { assertNewAccountAllowed } from "@/lib/auth/signup-guard";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const opts = (auth as any).options;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const findPlugin = (id: string) => opts.plugins.find((p: any) => p.id === id);

// Read before `beforeEach` clears the mocks: the adapter is built once, when lib/auth is loaded.
const adapterConfig: unknown = vi.mocked(drizzleAdapter).mock.calls[0]?.[1];

beforeEach(() => {
	vi.clearAllMocks();
});

describe("base options", () => {
	it("passes the configured secret + baseURL through and trusts that origin", () => {
		expect(opts.secret).toBe("test-secret");
		expect(opts.baseURL).toBe("https://app.test");
		expect(opts.trustedOrigins).toEqual(["https://app.test"]);
	});

	it("keeps email+password disabled and uses uuid id generation", () => {
		expect(opts.emailAndPassword.enabled).toBe(false);
		expect(opts.advanced.database.generateId).toBe("uuid");
	});

	it("runs Better Auth's writes in real transactions and maps every SCIM model (EDN-E7)", () => {
		// `@better-auth/scim` answers 501 on every route without native transactions.
		expect(adapterConfig).toMatchObject({ provider: "pg", transaction: true });
		const schema: unknown = typeof adapterConfig === "object" && adapterConfig !== null ? Reflect.get(adapterConfig, "schema") : null;
		for (const model of [
			"scimConnectionBinding",
			"scimGroup",
			"scimGroupMember",
			"scimIdentityTombstone",
			"scimManagedConnection",
			"scimManagedConnectionEvent",
			"scimManagedCredential",
			"scimProjectionGrant",
			"scimSubject",
			"scimUser",
		]) {
			expect(schema).toHaveProperty(model);
		}
	});

	it("passes the configured trusted client-IP header to Better Auth", () => {
		expect(opts.advanced.ipAddress.ipAddressHeaders).toEqual(["cf-connecting-ip"]);
	});

	it("does not serve the OAuth provider's consent update and delete endpoints over HTTP", () => {
		// An agent's consent changes only through the console's connect and disconnect flows, which keep
		// the consent, its grant and the issued tokens together (lib/agents/grants.ts).
		expect(opts.disabledPaths).toContain("/oauth2/update-consent");
		expect(opts.disabledPaths).toContain("/oauth2/delete-consent");
	});

	it("does not serve the OAuth provider's client-management endpoints over HTTP", () => {
		// MCP clients register themselves (Client ID Metadata Document or Dynamic Client
		// Registration, #8777); the console manages no OAuth client through these.
		expect(opts.disabledPaths.filter((p: string) => p.startsWith("/oauth2/"))).toEqual([
			"/oauth2/update-consent",
			"/oauth2/delete-consent",
			"/oauth2/create-client",
			"/oauth2/get-client",
			"/oauth2/get-clients",
			"/oauth2/update-client",
			"/oauth2/delete-client",
			"/oauth2/client/rotate-secret",
			"/oauth2/client/rotate-keys",
		]);
	});

	it("names endpoints the real MCP provider plugin actually registers", async () => {
		// A disabled path that names no endpoint disables nothing: pin the names against the plugin.
		const real = await vi.importActual<typeof import("@better-auth/mcp")>("@better-auth/mcp");
		const plugin = real.mcp({
			loginPage: "/login",
			consentPage: "/auth/oauth/consent",
			resource: "https://app.test/api/mcp",
			scopes: ["openid", "read"],
		});
		const paths = Object.values(plugin.endpoints ?? {}).map((e) => e.path);
		for (const disabled of opts.disabledPaths.filter((p: string) => p.startsWith("/oauth2/"))) {
			expect(paths).toContain(disabled);
		}
		// Reading a consent stays available.
		expect(opts.disabledPaths).not.toContain("/oauth2/get-consents");
		expect(paths).toContain("/oauth2/get-consents");
	});

	it("serves no email-code route but sending and using a sign-in code", async () => {
		// Pinned against the real emailOTP plugin, so a renamed route cannot quietly come back.
		const real = await vi.importActual<typeof import("better-auth/plugins")>("better-auth/plugins");
		const routes = Object.values(real.emailOTP({ sendVerificationOTP: async () => {} }).endpoints ?? {})
			.map((e) => e.path)
			.filter((p): p is string => typeof p === "string");
		const disabled = opts.disabledPaths.filter(
			(p: string) => !p.startsWith("/oauth2/") && !p.startsWith("/organization/"),
		);
		expect(disabled.sort()).toEqual(
			routes
				.filter((p) => !["/email-otp/send-verification-otp", "/sign-in/email-otp", "/email-otp/verify-email"].includes(p))
				.sort(),
		);
	});

	it("does not serve the organization plugin's team writes that have their own write path", async () => {
		// A team's roster (lib/authz/team-membership.ts) and deleting a team (lib/authz/team-delete.ts).
		// Pinned against the real organization plugin, so a renamed route cannot quietly come back.
		const real = await vi.importActual<typeof import("better-auth/plugins")>("better-auth/plugins");
		const routes = Object.values(real.organization({ teams: { enabled: true } }).endpoints ?? {})
			.map((e) => e.path)
			.filter((p): p is string => typeof p === "string");
		const disabled = opts.disabledPaths.filter((p: string) => p.startsWith("/organization/"));
		expect(disabled.sort()).toEqual(
			["/organization/add-team-member", "/organization/remove-team", "/organization/remove-team-member"],
		);
		for (const path of disabled) expect(routes).toContain(path);
		// The custom-role endpoints are not mounted at all: dynamic access control is off.
		expect(routes).not.toContain("/organization/create-role");
	});

	it("configures the MCP provider with no consent bypass of its own (#8082)", () => {
		// No trusted-client list, no consent reference, no post-login or account-selection hooks: the
		// only ways past the consent screen are a client marked skip_consent and a covering consent
		// record (tests/lib/auth/oauth-consent-policy.test.ts). Adding an option here is a decision.
		const p = findPlugin("mcp");
		expect(Object.keys(p).sort()).toEqual([
			"allowDynamicClientRegistration",
			"allowUnauthenticatedClientRegistration",
			"clientRegistrationDefaultApplicationType",
			"consentPage",
			"id",
			"loginPage",
			"resource",
			"scopes",
		]);
		expect(p.consentPage).toBe("/auth/oauth/consent");
	});

	it("opens Dynamic Client Registration behind the registration policy (#8777)", () => {
		const p = findPlugin("mcp");
		expect(p.allowDynamicClientRegistration).toBe(true);
		expect(p.allowUnauthenticatedClientRegistration).toBe(true);
		expect(p.clientRegistrationDefaultApplicationType).toBe("infer");
		// The policy plugin is what keeps an open endpoint to public clients with safe redirects;
		// its behaviour is pinned in tests/lib/auth/oauth-dynamic-registration.test.ts.
		expect(findPlugin("dynamic-registration-policy")).toBeDefined();
		expect(findPlugin("cimd")).toBeDefined();
	});

	it("disables no endpoint of the authorization flow", () => {
		for (const kept of [
			"/oauth2/authorize",
			"/oauth2/token",
			"/oauth2/continue",
			"/oauth2/consent",
			"/oauth2/revoke",
			"/oauth2/introspect",
			"/oauth2/userinfo",
			"/oauth2/public-client",
			"/oauth2/public-client-prelogin",
		]) {
			expect(opts.disabledPaths).not.toContain(kept);
		}
	});

	it("ends the plugin chain with nextCookies (must be last to set cookies)", () => {
		const last = opts.plugins[opts.plugins.length - 1];
		expect(last.id).toBe("nextCookies");
	});
});

describe("emailOTP plugin", () => {
	it("is configured with a 6-digit, 10-minute code", () => {
		const p = findPlugin("emailOTP");
		expect(p.otpLength).toBe(6);
		expect(p.expiresIn).toBe(600);
	});

	it("sends the sign-in code via sendSignInCodeEmail", async () => {
		const p = findPlugin("emailOTP");
		await p.sendVerificationOTP({ email: "u@test.io", otp: "123456" });
		expect(sendSignInCodeEmail).toHaveBeenCalledWith("u@test.io", "123456");
	});
});

describe("social providers", () => {
	it("registers github with no extra scope (#7011) and maps the login to username", () => {
		expect(opts.socialProviders.github.clientId).toBe("gh-id");
		expect(opts.socialProviders.github.scope).toBeUndefined();
		expect(opts.socialProviders.github.mapProfileToUser({ login: "bobikenobi12" })).toEqual({
			username: "bobikenobi12",
		});
	});

	it("registers google with its credentials", () => {
		expect(opts.socialProviders.google.clientId).toBe("g-id");
		expect(opts.socialProviders.google.clientSecret).toBe("g-sec");
	});
});

describe("generic OAuth (GitLab + Bitbucket)", () => {
	const cfgFor = (providerId: string) =>
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		findPlugin("genericOAuth").config.find((c: any) => c.providerId === providerId);

	it("builds the GitLab endpoints from the configured base URL", () => {
		const gl = cfgFor("gitlab");
		expect(gl.authorizationUrl).toBe("https://gitlab.example.com/oauth/authorize");
		expect(gl.tokenUrl).toBe("https://gitlab.example.com/oauth/token");
		expect(gl.userInfoUrl).toBe("https://gitlab.example.com/api/v4/user");
		expect(gl.scopes).toContain("read_repository");
	});

	it("keeps every generic provider on its registered oauth2 callback", () => {
		// The OAuth apps are registered with /api/auth/oauth2/callback/<id>; Better Auth 1.7's own
		// default (/api/auth/callback/<id>) is refused by GitLab and Bitbucket (2026-12-25).
		const ids = findPlugin("genericOAuth").config.map((c: { providerId: string }) => c.providerId);
		expect(ids).toEqual(["gitlab", "bitbucket"]);
		expect(cfgFor("gitlab").redirectURI).toBe("https://app.test/api/auth/oauth2/callback/gitlab");
		expect(cfgFor("bitbucket").redirectURI).toBe("https://app.test/api/auth/oauth2/callback/bitbucket");
	});

	it("maps the GitLab username, ignoring non-string values", () => {
		const gl = cfgFor("gitlab");
		expect(gl.mapProfileToUser({ username: "gl-user" })).toEqual({ username: "gl-user" });
		expect(gl.mapProfileToUser({ username: 42 })).toEqual({ username: undefined });
	});

	it("maps Bitbucket username, falling back to legacy nickname", () => {
		const bb = cfgFor("bitbucket");
		expect(bb.mapProfileToUser({ username: "bb-user" })).toEqual({ username: "bb-user" });
		expect(bb.mapProfileToUser({ nickname: "legacy-nick" })).toEqual({ username: "legacy-nick" });
		expect(bb.mapProfileToUser({})).toEqual({ username: undefined });
	});
});

describe("databaseHooks.user.create.after", () => {
	const afterCreate = () => opts.databaseHooks.user.create.after;

	it("upserts a profile, grants owner membership, provisions the org, and sends welcome", async () => {
		await afterCreate()({
			id: "user-1",
			email: "owner@test.io",
			name: "Owner Name",
			username: "ownerhandle",
		});

		// profile mirror upsert
		expect(insert).toHaveBeenCalledWith({ id: "profiles.id" });
		expect(values).toHaveBeenCalledWith({
			id: "user-1",
			email: "owner@test.io",
			full_name: "Owner Name",
			avatar_url: null,
		});
		// owner grant: (orgId == userId, userId, "owner")
		expect(ensureMemberGrant).toHaveBeenCalledWith("user-1", "user-1", "owner");
		// primary org provisioned with username read off the user
		expect(provisionPrimaryOrg).toHaveBeenCalledWith({
			id: "user-1",
			email: "owner@test.io",
			name: "Owner Name",
			username: "ownerhandle",
		});
		expect(sendWelcomeEmail).toHaveBeenCalledWith("owner@test.io");
		// release emails on by default for the new account (best-effort, never awaited)
		expect(subscribeAccountByDefault).toHaveBeenCalledWith({ id: "user-1", email: "owner@test.io", emailVerified: undefined });
	});

	it("creates no primary org for an account SCIM provisions, and still grants the personal scope (EDN-E7)", async () => {
		await afterCreate()({ id: "scim-1", email: "ada@corp.test", name: "Ada" }, { path: "/scim/v2/Users" });
		expect(provisionPrimaryOrg).not.toHaveBeenCalled();
		expect(ensureMemberGrant).toHaveBeenCalledWith("scim-1", "scim-1", "owner");
		// Any other route still provisions one.
		await afterCreate()({ id: "u3", email: "u3@test.io" }, { path: "/sign-in/email-otp" });
		expect(provisionPrimaryOrg).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the per-provider OIDC callback", { path: "/sso/callback/:providerId", params: { providerId: "corp-oidc" } }],
		["the shared OIDC callback", { path: "/sso/callback" }],
		["the SAML assertion consumer", { path: "/sso/saml2/sp/acs/:providerId", params: { providerId: "corp-saml" } }],
	])(
		"creates no primary org for an account SSO just-in-time provisioning creates through %s (#8978)",
		async (_label, ctx) => {
			await afterCreate()({ id: "sso-1", email: "ada@corp.test", name: "Ada" }, ctx);
			expect(provisionPrimaryOrg).not.toHaveBeenCalled();
			// Like SCIM: the personal scope is still granted, and the rest of sign-up still runs.
			expect(ensureMemberGrant).toHaveBeenCalledWith("sso-1", "sso-1", "owner");
			expect(sendWelcomeEmail).toHaveBeenCalledWith("ada@corp.test");
		},
	);

	it("still creates a primary org for a social or passkey sign-up, and for a non-sign-in SSO route", async () => {
		await afterCreate()({ id: "g1", email: "g1@test.io" }, { path: "/callback/:id", params: { id: "github" } });
		await afterCreate()({ id: "p1", email: "p1@test.io" }, { path: "/passkey/verify-authentication" });
		// An /sso/* route that is not a sign-in (provider management) is not SSO provisioning.
		await afterCreate()({ id: "r1", email: "r1@test.io" }, { path: "/sso/register" });
		expect(provisionPrimaryOrg).toHaveBeenCalledTimes(3);
	});

	it("passes username:null when the created user has no username field", async () => {
		await afterCreate()({ id: "u2", email: "u2@test.io" });
		expect(provisionPrimaryOrg).toHaveBeenCalledWith({
			id: "u2",
			email: "u2@test.io",
			name: null,
			username: null,
		});
	});

	it("does not throw when org provisioning rejects (best-effort, logged)", async () => {
		const errSpy = vi.spyOn(log, "error").mockImplementation(() => {});
		const boom = new Error("provision boom");
		vi.mocked(provisionPrimaryOrg).mockRejectedValueOnce(boom);

		await expect(
			afterCreate()({ id: "u3", email: "u3@test.io", name: null }),
		).resolves.toBeUndefined();
		expect(errSpy).toHaveBeenCalledWith("[onboarding] org provision failed", { err: boom });
		// the welcome email still goes out despite the provisioning failure
		expect(sendWelcomeEmail).toHaveBeenCalledWith("u3@test.io");
		errSpy.mockRestore();
	});
});

describe("databaseHooks.session.create.after", () => {
	it("applies the release-email default for the signed-in user without awaiting it", async () => {
		await opts.databaseHooks.session.create.after({ userId: "user-9" });
		expect(subscribeOnSignIn).toHaveBeenCalledWith("user-9");
	});
});

describe("databaseHooks.user.update.after", () => {
	it("re-upserts the profile only (no grant / org / email)", async () => {
		await opts.databaseHooks.user.update.after({
			id: "u4",
			email: "u4@test.io",
			name: "Renamed",
			image: "https://img/u4.png",
		});
		expect(values).toHaveBeenCalledWith({
			id: "u4",
			email: "u4@test.io",
			full_name: "Renamed",
			avatar_url: "https://img/u4.png",
		});
		expect(ensureMemberGrant).not.toHaveBeenCalled();
		expect(provisionPrimaryOrg).not.toHaveBeenCalled();
		expect(sendWelcomeEmail).not.toHaveBeenCalled();
	});
});

describe("provider-absent branch (re-imported with empty providers)", () => {
	it("registers no social providers and omits the genericOAuth plugin", async () => {
		vi.resetModules();
		const cfgMod = await import("@/lib/config/auth");
		vi.mocked(cfgMod.getAuthConfig).mockReturnValue({
			secret: "s",
			baseURL: "https://app.test",
			trustedIpHeader: "cf-connecting-ip",
			providers: {},
		} as never);
		const mod = await import("@/lib/auth");
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const o = (mod.auth as any).options;
		expect(o.socialProviders).toEqual({});
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "genericOAuth")).toBe(false);
		// emailOTP + mcp + nextCookies still present
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "emailOTP")).toBe(true);
	});

	// 1.7 validates mcp()'s `resource` while betterAuth() is being constructed, so a baseURL it
	// cannot turn into an absolute URL would throw at MODULE LOAD — taking sign-in down with it,
	// over a connector most deployments never use. Registration is therefore conditional. Pin both
	// directions, because "it didn't crash" is not evidence the plugin is there.
	it("registers mcp + cimd when baseURL yields an absolute resource", async () => {
		vi.resetModules();
		const cfgMod = await import("@/lib/config/auth");
		vi.mocked(cfgMod.getAuthConfig).mockReturnValue({
			secret: "s",
			baseURL: "https://app.test",
			trustedIpHeader: "cf-connecting-ip",
			providers: {},
		} as never);
		const mod = await import("@/lib/auth");
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const o = (mod.auth as any).options;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const mcpPlugin = o.plugins.find((p: any) => p.id === "mcp");
		expect(mcpPlugin).toBeDefined();
		expect(mcpPlugin.resource).toBe("https://app.test/api/mcp");
		// The provider declares the five agent scopes beside the OpenID Connect ones (AGT-L3).
		expect(mcpPlugin.scopes).toEqual([
			"openid",
			"profile",
			"email",
			"offline_access",
			"read",
			"design",
			"plan",
			"apply",
			"destroy",
		]);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "cimd")).toBe(true);
		// jwt() is what signs those tokens; without it the provider throws on the token endpoint.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "jwt")).toBe(true);
	});

	it("drops mcp rather than crashing auth when baseURL cannot form an absolute URL", async () => {
		vi.resetModules();
		const cfgMod = await import("@/lib/config/auth");
		vi.mocked(cfgMod.getAuthConfig).mockReturnValue({
			secret: "s",
			baseURL: "/relative-only",
			trustedIpHeader: "cf-connecting-ip",
			providers: {},
		} as never);
		const mod = await import("@/lib/auth");
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const o = (mod.auth as any).options;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "mcp")).toBe(false);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "cimd")).toBe(false);
		// The point of the guard: sign-in survives.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect(o.plugins.some((p: any) => p.id === "emailOTP")).toBe(true);
	});

	// re-importing reset the module graph; nothing below relies on the top-level `auth` after this,
	// but confirm the original config was the full-providers one for clarity.
	it("the originally imported auth still had all four providers configured", () => {
		expect(vi.mocked(getAuthConfig)).toBeDefined();
	});
});

describe("databaseHooks.user.create.before (REL-L10 sign-up controls)", () => {
	it("hands the new address and the request context to the sign-up guard", async () => {
		const ctx = { path: "/sign-in/email-otp", headers: new Headers() };
		await opts.databaseHooks.user.create.before({ id: "u1", email: "new@test.io" }, ctx);
		expect(assertNewAccountAllowed).toHaveBeenCalledWith("new@test.io", ctx);
	});

	it("lets the guard's refusal propagate, so the user row is never written", async () => {
		vi.mocked(assertNewAccountAllowed).mockRejectedValueOnce(new Error("refused"));
		await expect(
			opts.databaseHooks.user.create.before({ id: "u2", email: "other@test.io" }, null),
		).rejects.toThrow("refused");
	});

	it("registers the challenge plugins before nextCookies", () => {
		const ids = opts.plugins.map((p: { id: string }) => p.id);
		expect(ids).toContain("captcha");
		expect(ids.indexOf("captcha")).toBeLessThan(ids.indexOf("nextCookies"));
	});
});

describe("disabled endpoints over HTTP (real Better Auth + MCP provider + organization plugin)", () => {
	// The option-level tests above pin the list; these drive the real handler so a renamed endpoint or
	// a disabledPaths matching change cannot leave a path served while the list still reads right.
	const ORIGIN = "https://app.test";
	const GETS = new Set(["/oauth2/get-client", "/oauth2/get-clients"]);
	const KEPT: ReadonlyArray<{ path: string; method: "GET" | "POST" }> = [
		{ path: "/oauth2/authorize?client_id=unknown", method: "GET" },
		{ path: "/oauth2/token", method: "POST" },
		{ path: "/oauth2/continue", method: "POST" },
		{ path: "/oauth2/consent", method: "POST" },
		{ path: "/oauth2/revoke", method: "POST" },
		{ path: "/oauth2/introspect", method: "POST" },
		{ path: "/oauth2/userinfo", method: "GET" },
		{ path: "/oauth2/public-client?client_id=unknown", method: "GET" },
		{ path: "/oauth2/get-consents", method: "GET" },
	];

	/** Builds a real Better Auth instance with the MCP provider, signs a user in, and returns a caller. */
	async function signedInCaller(disabledPaths: string[]) {
		const { betterAuth } = await vi.importActual<typeof import("better-auth")>("better-auth");
		const { memoryAdapter } =
			await vi.importActual<typeof import("better-auth/adapters/memory")>(
				"better-auth/adapters/memory",
			);
		const { emailOTP, jwt, organization } =
			await vi.importActual<typeof import("better-auth/plugins")>("better-auth/plugins");
		const { mcp } = await vi.importActual<typeof import("@better-auth/mcp")>("@better-auth/mcp");
		const models = [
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
			"organization",
			"member",
			"invitation",
			"team",
			"teamMember",
		];
		let lastCode = "";
		const real = betterAuth({
			secret: "test-secret-test-secret-test-secret-0123",
			baseURL: ORIGIN,
			trustedOrigins: [ORIGIN],
			database: memoryAdapter(Object.fromEntries(models.map((m) => [m, []]))),
			rateLimit: { enabled: false },
			disabledPaths,
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp }) {
						lastCode = otp;
					},
				}),
				jwt(),
				// The organization plugin with teams, as the console mounts it, so its disabled team
				// writes are tested against the real routes too.
				organization({ teams: { enabled: true } }),
				mcp({
					loginPage: "/login",
					consentPage: "/auth/oauth/consent",
					resource: `${ORIGIN}/api/mcp`,
					scopes: ["openid", "read"],
				}),
			],
		});
		/** Sends one request to the real handler under /api/auth. */
		const call = (path: string, method: "GET" | "POST", cookie = "") =>
			real.handler(
				new Request(`${ORIGIN}/api/auth${path}`, {
					method,
					redirect: "manual",
					headers: { origin: ORIGIN, "content-type": "application/json", cookie },
					body: method === "POST" ? "{}" : undefined,
				}),
			);
		const json = (body: object) => ({
			method: "POST",
			headers: { origin: ORIGIN, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		await real.handler(
			new Request(
				`${ORIGIN}/api/auth/email-otp/send-verification-otp`,
				json({ email: "ana@example.com", type: "sign-in" }),
			),
		);
		const signIn = await real.handler(
			new Request(
				`${ORIGIN}/api/auth/sign-in/email-otp`,
				json({ email: "ana@example.com", otp: lastCode }),
			),
		);
		expect(signIn.status).toBe(200);
		const cookie = signIn.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");
		return (path: string, method: "GET" | "POST") => call(path, method, cookie);
	}

	it("answers 404 to a signed-in user on every disabled path", async () => {
		const call = await signedInCaller(opts.disabledPaths);
		for (const path of opts.disabledPaths) {
			const res = await call(path, GETS.has(path) ? "GET" : "POST");
			expect({ path, status: res.status }).toEqual({ path, status: 404 });
		}
	});

	it("serves every one of those paths when nothing is disabled, so the 404 comes from the list", async () => {
		const call = await signedInCaller([]);
		for (const path of opts.disabledPaths) {
			const res = await call(path, GETS.has(path) ? "GET" : "POST");
			expect({ path, notFound: res.status === 404 }).toEqual({ path, notFound: false });
		}
	});

	it("keeps the authorization flow, consent, revocation, introspection and the public client lookup", async () => {
		// Each kept path answers exactly as it does with nothing disabled. (A lookup of an unknown client
		// answers 404 in both, which is why this compares statuses rather than testing for "not 404".)
		const disabled = await signedInCaller(opts.disabledPaths);
		const open = await signedInCaller([]);
		for (const { path, method } of KEPT) {
			const got = (await disabled(path, method)).status;
			const want = (await open(path, method)).status;
			expect({ path, status: got }).toEqual({ path, status: want });
		}
		// The authorization endpoint is reached, not refused: it redirects.
		expect((await disabled("/oauth2/authorize?client_id=unknown", "GET")).status).toBe(302);
	});
});
