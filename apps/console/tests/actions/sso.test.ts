// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the `sso.providers` read's body (`readSsoProviders`, moved from the
// `getSsoProviders`/`listSsoProviders` actions by #6129): stub the actor + a thenable drizzle chain
// (so `await db.select()…where()…orderBy()` resolves to seeded rows), keep the real JSON parsing +
// X509 fingerprint logic, and assert the oidc/saml type derivation, IdP-detail extraction, and the
// org-scoped query.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
// The procedure module reaches the PDP for its bootstrap path; stub it so this read-path suite stays
// I/O-free and doesn't boot the authz stack at import time.
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({ can: vi.fn().mockResolvedValue({ allowed: true }) }),
}));

// The bootstrap's SP origin is the auth server's base URL (EDN-H7, #6904); stubbed per case below.
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: vi.fn() }));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: () => ({ sso: true }) }));

import { readSsoBootstrap, readSsoProviders as getSsoProviders } from "@/lib/rpc/procedures/sso";
import { authorizeQuiet } from "@/lib/authz/guard";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";

// A real self-signed cert (generated for the test). Its SHA-256 fingerprint is fixed below.
const CERT_FP =
	"87:AA:C6:6C:3E:B9:FC:9A:14:AA:99:7F:F1:47:01:AD:04:45:5D:EA:81:D5:21:23:EE:B9:24:1C:BB:C9:7E:33";
const CERT_BARE =
	"MIIC/zCCAeegAwIBAgIUJug4tvX2gWaqUcm6ueAV5idrrAcwDQYJKoZIhvcNAQELBQAwDzENMAsGA1UEAwwEdGVzdDAeFw0yNjA2MjgxNzUzMDBaFw0yNzA2MjgxNzUzMDBaMA8xDTALBgNVBAMMBHRlc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDRuZkgJrPr1PIppNXBBTigGB3LtIjqaf6cXiXy0LSQ4Zsa0iLvE5T8NdDzojSPth9LEhNjqqu+kXO8PZ9FbatjLhCeqqf5bec8Nfl51Zb+aQbbeneUdz+NhaltRBvKjbkQYf3ngrP8coYt3S5YVpgQ6nnamqlviM68fjy1i8N6eiaj4//jAmNYDlmijnhOb5jBmzd80RyZy9OP0oOfZduc8VdLwcD6fB8+tl4fnu2NyoFYF3nvFsqVHWijRttdB6cAic/RgMgBrnZu/dF6fVXWghl6Vhd0UGHBVcz6hJv35IVBnoab3RNEa2feZBrJiw4BgtBD2pOciRrsJVTJEOLzAgMBAAGjUzBRMB0GA1UdDgQWBBQiPN5u55bBUolOs1Sq4uEEgqDMpzAfBgNVHSMEGDAWgBQiPN5u55bBUolOs1Sq4uEEgqDMpzAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQC0q1+hFENKEQgGWTYcU0gprT03oy2+RPgobGa/Adi1vTPpq21pdRkeGfbewaNg8Y7lHsHM3yNgBC2yfS7T6Q5RkHv5j8jPB6t2BqCXD7H7e49pu2DavN10ZZWb9Yw7l4iZn7Dy7kq1FEYIkAtWMngdKDZoQGvdDpJE2SO/ZjzWDNn0eM400BaAXzU31YqSiwTb5KPABQy4+Hyp+WcMrs1kDZBxgfKoNIiA+jhpwlCIwWMP9gMoJBKoJ5Io66loHyAInjC2b12bWPVvJSDCKru1rQ90A39jsKunfCyhOSBNok6WqUGTitrQHnBuqSYan4zvWT9DnkF4KU97BYzZ5FLt";
const CERT_PEM = `-----BEGIN CERTIFICATE-----\n${CERT_BARE}\n-----END CERTIFICATE-----`;

/** A drizzle-ish chain whose builders return itself and which awaits to `rows`. Records `.where()`. */
function mockDb(rows: unknown[]) {
	const whereSpy = vi.fn();
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: (...a: unknown[]) => {
			whereSpy(...a);
			return db;
		},
		orderBy: () => db,
		groupBy: () => db,
		then: (resolve: (v: unknown) => void) => resolve(rows),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return { whereSpy };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorizeQuiet).mockResolvedValue({
		orgId: "org-1",
		userId: "user-1",
	} as never);
});

describe("readSsoProviders (sso.providers)", () => {
	it("returns an empty list when no providers are registered", async () => {
		mockDb([]);
		expect(await getSsoProviders()).toEqual([]);
	});

	it("derives type=oidc and surfaces the client id (never the secret) when oidcConfig is present", async () => {
		mockDb([
			{
				id: "p-1",
				providerId: "okta-oidc",
				domain: "acme.com",
				issuer: "https://okta.com",
				oidcConfig: JSON.stringify({ clientId: "client-abc", clientSecret: "shhh" }),
				samlConfig: null,
				domainVerified: true,
			},
		]);
		const rows = await getSsoProviders();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toEqual({
			id: "p-1",
			providerId: "okta-oidc",
			domain: "acme.com",
			issuer: "https://okta.com",
			type: "oidc",
			domainVerified: true,
			ssoUrl: null,
			certFingerprint: null,
			clientId: "client-abc",
			idpEntityId: null,
			cert: null,
			linkedAccounts: 0,
		});
		// Secret is never exposed on the returned shape.
		expect(JSON.stringify(rows[0])).not.toContain("shhh");
	});

	it("derives type=saml and computes the SHA-256 fingerprint from a bare-base64 cert", async () => {
		mockDb([
			{
				id: "p-2",
				providerId: "onelogin-saml",
				domain: "beta.com",
				issuer: "https://idp.beta.com",
				oidcConfig: null,
				samlConfig: JSON.stringify({ entryPoint: "https://idp.beta.com/sso", cert: CERT_BARE }),
				domainVerified: false,
			},
		]);
		const [row] = await getSsoProviders();
		expect(row.type).toBe("saml");
		expect(row.ssoUrl).toBe("https://idp.beta.com/sso");
		expect(row.certFingerprint).toBe(CERT_FP);
		expect(row.clientId).toBeNull();
		expect(row.domainVerified).toBe(false);
		// #8363: the certificate is summarised for the page, never echoed as PEM.
		expect(row.cert).toMatchObject({ sha256: CERT_FP, expired: expect.any(Boolean) });
		expect(JSON.stringify(row)).not.toContain(CERT_BARE.slice(0, 40));
	});

	it("reads a SAML provider's IdP entity id apart from its issuer, the SP entity id (#8363)", async () => {
		mockDb([
			{
				id: "p-9",
				providerId: "okta",
				domain: "acme.com",
				issuer: "https://console.example/api/auth/sso/saml2/sp/metadata?providerId=okta",
				oidcConfig: null,
				samlConfig: JSON.stringify({ entryPoint: "https://idp/sso", idpMetadata: { entityID: "http://www.okta.com/exk1" } }),
				domainVerified: true,
			},
		]);
		const [row] = await getSsoProviders();
		expect(row.idpEntityId).toBe("http://www.okta.com/exk1");
		expect(row.issuer).toBe("https://console.example/api/auth/sso/saml2/sp/metadata?providerId=okta");
	});

	it("accepts a PEM-wrapped cert and yields the same fingerprint", async () => {
		mockDb([
			{
				id: "p-3",
				providerId: "saml-pem",
				domain: "pem.com",
				issuer: "https://idp.pem.com",
				oidcConfig: null,
				samlConfig: JSON.stringify({ cert: CERT_PEM }),
				domainVerified: true,
			},
		]);
		const [row] = await getSsoProviders();
		expect(row.certFingerprint).toBe(CERT_FP);
		expect(row.ssoUrl).toBeNull(); // no entryPoint configured
	});

	it("returns null fingerprint for an unparseable cert and null ssoUrl when absent", async () => {
		mockDb([
			{
				id: "p-4",
				providerId: "saml-bad",
				domain: "bad.com",
				issuer: "https://idp.bad.com",
				oidcConfig: null,
				samlConfig: JSON.stringify({ cert: "not-a-real-certificate" }),
				domainVerified: false,
			},
		]);
		const [row] = await getSsoProviders();
		expect(row.type).toBe("saml");
		expect(row.certFingerprint).toBeNull();
		expect(row.ssoUrl).toBeNull();
	});

	it("tolerates malformed config JSON, falling back to saml with null IdP details", async () => {
		mockDb([
			{
				id: "p-5",
				providerId: "broken",
				domain: "broken.com",
				issuer: "https://idp.broken.com",
				oidcConfig: null,
				samlConfig: "{not json",
				domainVerified: false,
			},
		]);
		const [row] = await getSsoProviders();
		expect(row.type).toBe("saml"); // no oidcConfig → saml
		expect(row.ssoUrl).toBeNull();
		expect(row.certFingerprint).toBeNull();
		expect(row.clientId).toBeNull();
	});

	it("reports type=unknown when NEITHER config is stored (a broken row)", async () => {
		// Previously `oidcConfig ? "oidc" : "saml"` mislabelled a config-less row as SAML,
		// hiding a broken provider behind a plausible-looking protocol.
		mockDb([
			{
				id: "p-6",
				providerId: "empty",
				domain: "empty.com",
				issuer: "https://idp.empty.com",
				oidcConfig: null,
				samlConfig: null,
				domainVerified: false,
			},
		]);
		const [row] = await getSsoProviders();
		expect(row.type).toBe("unknown");
	});

	it("scopes the query to the active organization", async () => {
		const { whereSpy } = mockDb([]);
		await getSsoProviders();
		expect(authorizeQuiet).toHaveBeenCalledTimes(1);
		expect(whereSpy).toHaveBeenCalledTimes(1);
		// The where clause is a drizzle SQL object; assert it was passed (org-scoped predicate built).
		expect(whereSpy.mock.calls[0][0]).toBeTruthy();
	});

	it("maps multiple providers preserving order and per-row type", async () => {
		mockDb([
			{
				id: "a",
				providerId: "a-oidc",
				domain: "a.com",
				issuer: "ia",
				oidcConfig: JSON.stringify({ clientId: "ca" }),
				samlConfig: null,
				domainVerified: true,
			},
			{
				id: "b",
				providerId: "b-saml",
				domain: "b.com",
				issuer: "ib",
				oidcConfig: null,
				samlConfig: JSON.stringify({ entryPoint: "https://b/sso" }),
				domainVerified: false,
			},
		]);
		const rows = await getSsoProviders();
		expect(rows.map((r) => r.type)).toEqual(["oidc", "saml"]);
		expect(rows[0].clientId).toBe("ca");
		expect(rows[1].ssoUrl).toBe("https://b/sso");
	});
});

// EDN-H7 (#6904): the SP URLs the SSO page hands an IdP are built on THIS instance's auth origin.
// The old fallback to the hosted service would have registered a self-hosted instance's IdP
// against Alethia Labs' ACS and callback URLs.
describe("readSsoBootstrap — the SP origin", () => {
	/** Stubs the org lookup and the auth server's base URL. */
	function seed(baseURL: string) {
		const db: Record<string, unknown> = {};
		// The org row and the viewer's own membership both resolve to this: an owner of "acme".
		Object.assign(db, {
			select: () => db,
			from: () => db,
			innerJoin: () => db,
			where: () => db,
			limit: () => db,
			then: (resolve: (v: unknown) => void) => resolve([{ slug: "acme", name: "Acme Cloud", role: "owner" }]),
		});
		vi.mocked(getServiceDb).mockReturnValue(db as never);
		vi.mocked(getAuthConfig).mockReturnValue({
			secret: "test-secret",
			baseURL,
			trustedIpHeader: "cf-connecting-ip",
			providers: { github: null, google: null, gitlab: null, bitbucket: null },
		});
	}

	it("is a self-hosted instance's own auth origin, without a trailing slash", async () => {
		seed("https://alethia.example.com/");
		const bootstrap = await readSsoBootstrap();
		expect(bootstrap.origin).toBe("https://alethia.example.com");
		expect(bootstrap.slug).toBe("acme");
		expect(bootstrap.orgName).toBe("Acme Cloud");
	});

	it("propagates a missing auth origin instead of defaulting to the hosted service", async () => {
		seed("");
		vi.mocked(getAuthConfig).mockImplementation(() => {
			throw new Error("Invalid auth configuration");
		});
		await expect(readSsoBootstrap()).rejects.toThrow(/Invalid auth configuration/);
	});
});

// WHO CAN CHANGE WHAT (org settings design 2026-12-31, Δ3): the bootstrap names the owners only to a
// viewer who is not one, and the Manage members holders only to a viewer who lacks it. An owner who
// manages members is asked nothing.
describe("readSsoBootstrap — who can change what", () => {
	/**
	 * Each query resolves by WHAT it selects, so the answer does not depend on the order the read's
	 * parallel queries happen to settle in: the org row (`slug`), the viewer's own membership (`role`
	 * alone) and the members list (`name` and `role`).
	 */
	function seedBy(answers: { org: unknown[]; membership: unknown[]; members?: unknown[] }) {
		vi.mocked(getServiceDb).mockImplementation(() => {
			let fields: Record<string, unknown> = {};
			const db: Record<string, unknown> = {};
			Object.assign(db, {
				select: (f: Record<string, unknown>) => {
					fields = f;
					return db;
				},
				from: () => db,
				innerJoin: () => db,
				where: () => db,
				limit: () => db,
				then: (resolve: (v: unknown) => void) =>
					resolve("slug" in fields ? answers.org : "name" in fields ? (answers.members ?? []) : answers.membership),
			});
			return db as never;
		});
		vi.mocked(getAuthConfig).mockReturnValue({
			secret: "test-secret",
			baseURL: "https://alethialabs.io",
			trustedIpHeader: "cf-connecting-ip",
			providers: { github: null, google: null, gitlab: null, bitbucket: null },
		});
	}

	it("an owner is told nobody: there is nothing on the page they cannot change", async () => {
		seedBy({ org: [{ slug: "acme", name: "Acme Cloud" }], membership: [{ role: "owner" }] });
		const bootstrap = await readSsoBootstrap();
		expect(bootstrap.viewerIsOwner).toBe(true);
		expect(bootstrap.owners).toBeNull();
		expect(bootstrap.managers).toBeNull();
	});

	it("an admin is named the active owners, alphabetically, and an owner with no name is counted", async () => {
		seedBy({
			org: [{ slug: "acme", name: "Acme Cloud" }],
			membership: [{ role: "admin" }],
			members: [
				{ name: "Rafael Costa", role: "admin" },
				{ name: "Dana Okoye", role: "owner" },
				{ name: null, role: "owner" },
				{ name: "Mei Lin", role: "viewer" },
			],
		});
		const bootstrap = await readSsoBootstrap();
		expect(bootstrap.viewerIsOwner).toBe(false);
		expect(bootstrap.owners).toEqual({ names: ["Dana Okoye"], more: 1 });
		// The PDP mock allows manage_members, so the managers are not asked.
		expect(bootstrap.managers).toBeNull();
	});
});
