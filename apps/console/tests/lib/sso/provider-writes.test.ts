// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8317 — the shared SSO provider write path, core's half. Behind the caller's PDP check it decides
// who may write (an ACTIVE owner or admin, the plugin's own rule), whether the enterprise port is
// installed (the community build's upsell), and whether the row is the caller's org's; it hands the
// port the authentication server's parts the port repeats the checks of, and it records each write.
// The port's own checks and writes are ee/src/sso-ports/provider-writes.test.ts.

import type { SsoOidcDiscovery, SsoPort, SsoWriteContext } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";

const ORG = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";
const ID = "44444444-4444-4444-8444-444444444444";

const h = vi.hoisted(() => {
	const port: { current: SsoPort | null } = { current: null };
	const rows: unknown[] = [];
	return {
	role: vi.fn<(userId: string, orgId: string) => Promise<string | null>>(),
	port,
	rows,
	emit: vi.fn(),
	record: vi.fn(),
	createVerificationValue: vi.fn(async (): Promise<object | null> => ({})),
	discoverOidcProvider: vi.fn(async (_issuer: string): Promise<SsoOidcDiscovery> => ({ ok: false, message: "not under test" })),
	};
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/team-membership", () => ({ activeMembershipRole: h.role }));
vi.mock("@/lib/enterprise", () => ({ getSsoPort: () => h.port.current }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: h.emit }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: h.record }));
vi.mock("@/lib/sso/oidc-discovery", () => ({ discoverOidcProvider: h.discoverOidcProvider }));
vi.mock("@/lib/auth", () => ({
	auth: {
		$context: Promise.resolve({
			options: { socialProviders: { github: {}, google: {} } },
			socialProviders: [{ id: "github" }, { id: "gitlab" }],
			trustedProviders: ["email-password"],
			internalAdapter: { createVerificationValue: h.createVerificationValue },
		}),
	},
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.acme.test" }) }));
vi.mock("@/lib/db", () => {
	const chain: Record<string, unknown> = {};
	Object.assign(chain, {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: () => chain,
		then: (resolve: (v: unknown) => void) => resolve(h.rows),
	});
	return { getServiceDb: () => chain };
});

import {
	SSO_ADMIN_REQUIRED,
	SSO_IDP_ENTITY_ID_REQUIRED,
	SSO_OIDC_ISSUER_REQUIRED,
	SSO_UPSELL,
	deleteSsoProviderAs,
	isOrgAdminRole,
	registerSsoProviderAs,
	updateSsoProviderAs,
} from "@/lib/sso/provider-writes";

const ACTOR: Actor = { userId: USER, orgId: ORG, credential: "session" };

/** The stored provider the port answers with. */
const STORED = {
	id: ID,
	providerId: "okta",
	organizationId: ORG,
	domain: "acme.com",
	issuer: "https://acme.okta.com",
	type: "oidc" as const,
	domainVerified: false,
};

/** A port that records what it was given and answers success. */
function recordingPort() {
	const register = vi.fn<SsoPort["register"]>(async () => ({
		ok: true,
		value: { provider: STORED, domainVerification: { record: "_alethia-sso-okta", token: "t" } },
	}));
	const update = vi.fn<SsoPort["update"]>(async () => ({ ok: true, value: STORED }));
	const remove = vi.fn<SsoPort["delete"]>(async () => ({ ok: true, value: { deleted: true } }));
	const unused = async () => {
		throw new Error("not under test");
	};
	const port: SsoPort = {
		register,
		update,
		delete: remove,
		requestDomainVerification: unused,
		verifyDomain: unused,
		test: unused,
		readSamlMetadata: unused,
	};
	return { port, register, update, remove };
}

const DRAFT = {
	providerId: "okta",
	issuer: "https://acme.okta.com",
	domain: "acme.com",
	settings: { type: "oidc" as const, clientId: "c", clientSecret: "s" },
};

beforeEach(() => {
	vi.clearAllMocks();
	h.role.mockResolvedValue("admin");
	h.port.current = null;
	h.rows = [{ id: ID, providerId: "okta", domain: "acme.com", oidcConfig: "{}" }];
});

describe("who may write an identity provider", () => {
	it.each([
		["owner", true],
		["admin", true],
		["member, admin", true],
		["operator", false],
		["viewer", false],
		["member", false],
		["administrator", false],
	])("reads the stored role %j as the plugin's org admin: %s", (role, admin) => {
		expect(isOrgAdminRole(role)).toBe(admin);
	});

	it.each([
		["no active membership", null],
		["a role that is not owner or admin", "operator"],
	])("refuses a caller with %s, before the port is asked", async (_label, role) => {
		const { port, register, update, remove } = recordingPort();
		h.port.current = port;
		h.role.mockResolvedValue(role);
		const refusal = { ok: false, refusal: { kind: "forbidden", message: SSO_ADMIN_REQUIRED } };
		expect(await registerSsoProviderAs(ACTOR, DRAFT)).toEqual(refusal);
		expect(await updateSsoProviderAs(ACTOR, ID, { domain: "x.io" })).toEqual(refusal);
		expect(await deleteSsoProviderAs(ACTOR, ID)).toEqual(refusal);
		expect(register).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		expect(h.role).toHaveBeenCalledWith(USER, ORG);
	});

	it("answers the upsell for every write when no enterprise module provides the port", async () => {
		const upsell = { ok: false, refusal: { kind: "not-entitled", message: SSO_UPSELL } };
		expect(await registerSsoProviderAs(ACTOR, DRAFT)).toEqual(upsell);
		expect(await updateSsoProviderAs(ACTOR, ID, { domain: "x.io" })).toEqual(upsell);
		expect(await deleteSsoProviderAs(ACTOR, ID)).toEqual(upsell);
		expect(h.emit).not.toHaveBeenCalled();
	});
});

describe("registering", () => {
	it("hands the port the caller's org, the draft and the server's own checks, and records the write", async () => {
		const { port, register } = recordingPort();
		h.port.current = port;
		const outcome = await registerSsoProviderAs(ACTOR, DRAFT);
		expect(outcome).toMatchObject({ ok: true, value: { provider: STORED } });
		const [input, ctx] = register.mock.calls[0] ?? [];
		expect(input).toEqual({ organizationId: ORG, ...DRAFT });
		const write: SsoWriteContext | undefined = ctx;
		expect(write?.actorUserId).toBe(USER);
		expect([...(write?.reservedProviderIds ?? [])].sort()).toEqual(["email-password", "github", "gitlab", "google"]);
		// Discovery is the server's own, through its outbound guard — never the auth server's trusted origins (#8362).
		await write?.discoverOidc("https://idp.example");
		expect(h.discoverOidcProvider).toHaveBeenCalledWith("https://idp.example");
		expect(write).not.toHaveProperty("isTrustedOrigin");
		const expiresAt = new Date();
		await write?.storeVerificationValue({ identifier: "_x", value: "v", expiresAt });
		expect(h.createVerificationValue).toHaveBeenCalledWith({ identifier: "_x", value: "v", expiresAt });
		// A hook that blocks the store resolves null (better-auth 1.7.29): the port rejects rather
		// than letting a token nothing stored be handed out.
		h.createVerificationValue.mockResolvedValueOnce(null);
		await expect(write?.storeVerificationValue({ identifier: "_y", value: "w", expiresAt })).rejects.toThrow(
			"The verification value _y was not stored.",
		);
		expect(h.emit).toHaveBeenCalledWith(
			ORG,
			"authz.sso.edit",
			expect.objectContaining({ title: "SSO provider registered: okta", resource_id: ID, actor_id: USER }),
		);
		expect(h.record).toHaveBeenCalledWith(ACTOR, "create", { type: "sso_provider", id: ID });
	});

	// #8363 — Alethia sets a SAML provider's SP entity id; the IdP entity id is the admin's.
	it("registers a SAML provider with Alethia's SP entity id as its issuer and the IdP's own entity id", async () => {
		const { port, register } = recordingPort();
		h.port.current = port;
		await registerSsoProviderAs(ACTOR, {
			providerId: "okta",
			domain: "acme.com",
			settings: { type: "saml", entryPoint: "https://idp/sso", cert: "PEM", idpEntityId: "http://www.okta.com/exk1" },
		});
		expect(register.mock.calls[0]?.[0]).toMatchObject({
			issuer: "https://console.acme.test/api/auth/sso/saml2/sp/metadata?providerId=okta",
			settings: { type: "saml", entryPoint: "https://idp/sso", cert: "PEM", idpEntityId: "http://www.okta.com/exk1" },
		});
	});

	it("reads a SAML issuer from a client before #8363 as the IdP's entity id, never as the SP's", async () => {
		const { port, register } = recordingPort();
		h.port.current = port;
		await registerSsoProviderAs(ACTOR, {
			...DRAFT,
			settings: { type: "saml", entryPoint: "https://idp/sso", cert: "PEM" },
		});
		expect(register.mock.calls[0]?.[0]).toMatchObject({
			issuer: "https://console.acme.test/api/auth/sso/saml2/sp/metadata?providerId=okta",
			settings: { idpEntityId: "https://acme.okta.com" },
		});
	});

	it("refuses a SAML provider with no IdP entity id, and an OIDC provider with no issuer, before the port", async () => {
		const { port, register } = recordingPort();
		h.port.current = port;
		const saml = await registerSsoProviderAs(ACTOR, {
			providerId: "okta",
			domain: "acme.com",
			settings: { type: "saml", entryPoint: "https://idp/sso", cert: "PEM" },
		});
		expect(saml).toEqual({ ok: false, refusal: { kind: "invalid", message: SSO_IDP_ENTITY_ID_REQUIRED } });
		const oidc = await registerSsoProviderAs(ACTOR, { ...DRAFT, issuer: undefined });
		expect(oidc).toEqual({ ok: false, refusal: { kind: "invalid", message: SSO_OIDC_ISSUER_REQUIRED } });
		expect(register).not.toHaveBeenCalled();
	});

	it("passes the port's refusal through with its sentence, and records nothing", async () => {
		const { port, register } = recordingPort();
		register.mockResolvedValue({ ok: false, refusal: { reason: "conflict", capability: "sso", message: "taken" } });
		h.port.current = port;
		expect(await registerSsoProviderAs(ACTOR, DRAFT)).toEqual({ ok: false, refusal: { kind: "conflict", message: "taken" } });
		expect(h.emit).not.toHaveBeenCalled();
		expect(h.record).not.toHaveBeenCalled();
	});
});

describe("editing and removing", () => {
	it("answers a provider that is not the caller's org's as not found, without asking the port", async () => {
		const { port, update, remove } = recordingPort();
		h.port.current = port;
		h.rows = [];
		expect(await updateSsoProviderAs(ACTOR, ID, { domain: "x.io" })).toMatchObject({ ok: false, refusal: { kind: "not-found" } });
		expect(await deleteSsoProviderAs(ACTOR, ID)).toMatchObject({ ok: false, refusal: { kind: "not-found" } });
		expect(update).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("answers an id that is not a row id as not found, without reading", async () => {
		const { port } = recordingPort();
		h.port.current = port;
		h.rows = [{ id: ID, providerId: "okta", domain: "acme.com", oidcConfig: "{}" }];
		expect(await deleteSsoProviderAs(ACTOR, "okta")).toMatchObject({ ok: false, refusal: { kind: "not-found" } });
	});

	it("addresses the port by provider id in the caller's org, and puts a protocol-less mapping in the stored protocol", async () => {
		const { port, update } = recordingPort();
		h.port.current = port;
		await updateSsoProviderAs(ACTOR, ID, { issuer: "https://new", mapping: { email: "upn" } });
		expect(update.mock.calls[0]?.[0]).toEqual({
			providerId: "okta",
			organizationId: ORG,
			issuer: "https://new",
			oidc: { mapping: { email: "upn" } },
		});

		h.rows = [{ id: ID, providerId: "adfs", domain: "acme.com", oidcConfig: null }];
		await updateSsoProviderAs(ACTOR, ID, { saml: { cert: "NEW" }, mapping: { name: "cn" } });
		expect(update.mock.calls[1]?.[0]).toEqual({
			providerId: "adfs",
			organizationId: ORG,
			saml: { cert: "NEW", mapping: { name: "cn" } },
		});
		expect(h.record).toHaveBeenCalledWith(ACTOR, "edit", { type: "sso_provider", id: ID });
	});

	it("reads a SAML edit's issuer as the IdP entity id, and moves the SP entity id only when asked", async () => {
		const { port, update } = recordingPort();
		h.port.current = port;
		h.rows = [{ id: ID, providerId: "adfs", domain: "acme.com", oidcConfig: null }];
		await updateSsoProviderAs(ACTOR, ID, { issuer: "urn:adfs" });
		expect(update.mock.calls[0]?.[0]).toEqual({ providerId: "adfs", organizationId: ORG, saml: { idpEntityId: "urn:adfs" } });

		await updateSsoProviderAs(ACTOR, ID, { useStandardSpEntityId: true });
		expect(update.mock.calls[1]?.[0]).toEqual({
			providerId: "adfs",
			organizationId: ORG,
			issuer: "https://console.acme.test/api/auth/sso/saml2/sp/metadata?providerId=adfs",
		});
	});

	it("removes by provider id in the caller's org and records the removal", async () => {
		const { port, remove } = recordingPort();
		h.port.current = port;
		const outcome = await deleteSsoProviderAs(ACTOR, ID);
		expect(outcome).toEqual({ ok: true, value: { id: ID, providerId: "okta", domain: "acme.com" } });
		expect(remove).toHaveBeenCalledWith({ providerId: "okta", organizationId: ORG });
		expect(h.emit).toHaveBeenCalledWith(ORG, "authz.sso.delete", expect.objectContaining({ title: "SSO provider removed: okta" }));
		expect(h.record).toHaveBeenCalledWith(ACTOR, "destroy", { type: "sso_provider", id: ID });
	});

	it.each(["update", "delete"] as const)("passes a %s refusal of the port through", async (operation) => {
		const { port, update, remove } = recordingPort();
		const refused = { ok: false as const, refusal: { reason: "not-entitled" as const, capability: "sso", message: SSO_UPSELL } };
		update.mockResolvedValue(refused);
		remove.mockResolvedValue(refused);
		h.port.current = port;
		const outcome =
			operation === "update" ? await updateSsoProviderAs(ACTOR, ID, { domain: "x.io" }) : await deleteSsoProviderAs(ACTOR, ID);
		expect(outcome).toEqual({ ok: false, refusal: { kind: "not-entitled", message: SSO_UPSELL } });
		expect(h.record).not.toHaveBeenCalled();
	});
});
