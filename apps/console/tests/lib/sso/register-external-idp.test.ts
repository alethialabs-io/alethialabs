// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8362, end to end through core's ONE write path — `registerSsoProviderAs`, which the console's
// provider sheet (app/server/actions/sso.ts) and the CLI's `POST /api/cli/sso` both call. An owner
// registers OIDC against an external IdP with no operator configuration: the write context core
// hands the port discovers the issuer through the real outbound guard (the network stood in for at
// the guard's DNS and fetch), and the authentication server's trusted origins are never read.
//
// The port is a stand-in that does what the enterprise port does with discovery (store it, or answer
// its refusal); the enterprise port's own handling is ee/src/sso-ports/provider-writes.test.ts.

import type { SsoPort } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { UNREACHABLE_DESTINATION } from "@/lib/net/ssrf-guard";
import { PRIVATE_ISSUER_HINT } from "@/lib/sso/private-issuers";

/** The guard's refusal as a self-managed instance words it: the allowlist is named (#9008). */
const REFUSED = `${UNREACHABLE_DESTINATION} ${PRIVATE_ISSUER_HINT}`;

const ORG = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";
const ID = "44444444-4444-4444-8444-444444444444";

const h = vi.hoisted(() => {
	const port: { current: SsoPort | null } = { current: null };
	const fetched: string[] = [];
	return {
		port,
		hosts: new Map<string, string[]>(),
		routes: new Map<string, () => Response>(),
		fetched,
		/** Read by nothing on this path; a call is the regression. */
		isTrustedOrigin: vi.fn(() => false),
	};
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/authz/team-membership", () => ({ activeMembershipRole: async () => "owner" }));
vi.mock("@/lib/enterprise", () => ({ getSsoPort: () => h.port.current }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/auth", () => ({
	auth: {
		$context: Promise.resolve({
			options: { socialProviders: {} },
			socialProviders: [],
			trustedProviders: [],
			isTrustedOrigin: h.isTrustedOrigin,
			internalAdapter: { createVerificationValue: vi.fn() },
		}),
	},
}));
vi.mock("node:dns/promises", () => {
	const lookup = async (host: string) => {
		const addresses = h.hosts.get(host);
		if (!addresses) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
		return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
	};
	return { lookup, default: { lookup } };
});
vi.mock("undici", async (importOriginal) => {
	const actual = await importOriginal<typeof import("undici")>();
	return {
		...actual,
		fetch: async (input: URL | string) => {
			const url = input.toString();
			h.fetched.push(url);
			const route = h.routes.get(url);
			return route ? route() : new Response("not found", { status: 404 });
		},
	};
});

import { type SsoProviderDraft, registerSsoProviderAs } from "@/lib/sso/provider-writes";

const ACTOR: Actor = { userId: USER, orgId: ORG, credential: "session" };
const ISSUER = "https://login.microsoftonline.example/tenant-1/v2.0";

/** A port that stores what discovery answers, as the enterprise port does, and keeps it to read back. */
function discoveringPort() {
	const stored: { config: unknown } = { config: null };
	const unused = async () => {
		throw new Error("not under test");
	};
	const port: SsoPort = {
		register: async (input, ctx) => {
			const discovered = await ctx.discoverOidc(input.issuer);
			if (!discovered.ok) return { ok: false, refusal: { reason: "invalid", capability: "sso", message: discovered.message } };
			stored.config = discovered.config;
			return {
				ok: true,
				value: {
					provider: {
						id: ID,
						providerId: input.providerId,
						organizationId: input.organizationId,
						domain: input.domain,
						issuer: input.issuer,
						type: "oidc",
						domainVerified: false,
					},
					domainVerification: { record: `_alethia-sso-${input.providerId}`, token: "t" },
				},
			};
		},
		update: unused,
		delete: unused,
		requestDomainVerification: unused,
		verifyDomain: unused,
		test: unused,
		readSamlMetadata: unused,
	};
	return { port, stored };
}

const DRAFT: SsoProviderDraft = {
	providerId: "entra",
	issuer: ISSUER,
	domain: "acme.example",
	settings: { type: "oidc", clientId: "client-1", clientSecret: "s3cret" },
};

beforeEach(() => {
	h.hosts.clear();
	h.routes.clear();
	h.fetched.length = 0;
	h.isTrustedOrigin.mockClear();
	h.hosts.set("login.microsoftonline.example", ["93.184.216.34"]);
});

describe("an owner registering OIDC against an external IdP", () => {
	it("succeeds with no operator configuration, from the issuer's own discovery document", async () => {
		const { port, stored } = discoveringPort();
		h.port.current = port;
		h.routes.set(
			`${ISSUER}/.well-known/openid-configuration`,
			() =>
				new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: "https://login.microsoftonline.example/tenant-1/oauth2/v2.0/authorize",
						token_endpoint: "https://login.microsoftonline.example/tenant-1/oauth2/v2.0/token",
						jwks_uri: "https://login.microsoftonline.example/tenant-1/discovery/v2.0/keys",
						userinfo_endpoint: "https://graph.microsoft.example/oidc/userinfo",
						token_endpoint_auth_methods_supported: ["client_secret_post", "private_key_jwt", "client_secret_basic"],
					}),
					{ status: 200 },
				),
		);
		h.hosts.set("graph.microsoft.example", ["93.184.216.35"]);

		const outcome = await registerSsoProviderAs(ACTOR, DRAFT);

		expect(outcome).toMatchObject({ ok: true, value: { provider: { providerId: "entra", type: "oidc" } } });
		expect(stored.config).toMatchObject({
			issuer: ISSUER,
			tokenEndpoint: "https://login.microsoftonline.example/tenant-1/oauth2/v2.0/token",
			userInfoEndpoint: "https://graph.microsoft.example/oidc/userinfo",
			tokenEndpointAuthentication: "client_secret_basic",
		});
		expect(h.fetched).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
		// Redirect and callback trust is the authentication server's trusted origins, and it was never asked.
		expect(h.isTrustedOrigin).not.toHaveBeenCalled();
	});

	it("is refused for an issuer on a private address, with nothing fetched and the address not shown", async () => {
		const { port, stored } = discoveringPort();
		h.port.current = port;
		h.hosts.set("idp.internal.example", ["10.1.2.3"]);

		const outcome = await registerSsoProviderAs(ACTOR, { ...DRAFT, issuer: "https://idp.internal.example" });

		expect(outcome).toEqual({
			ok: false,
			refusal: { kind: "invalid", message: `OIDC discovery failed: ${REFUSED}` },
		});
		expect(stored.config).toBeNull();
		expect(h.fetched).toEqual([]);
	});
});
