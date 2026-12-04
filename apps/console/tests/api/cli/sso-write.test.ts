// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8317 — the CLI's SSO provider write routes are thin: the PDP check, the body, then the shared
// write path (`lib/sso/provider-writes.ts`, held in tests/lib/sso/provider-writes.test.ts, and the
// port's own checks in ee/src/sso-ports/provider-writes.test.ts). What is held here is the route's
// half:
//
//   · each route asks the PDP for `manage_members` on `member` and a PDP refusal returns before the
//     write path is called;
//   · the body is translated field for field — each protocol's fields to its own section, a field of
//     the other protocol refused on create, an unknown field refused on update;
//   · each refusal kind becomes its HTTP status with the write path's sentence, and nothing secret is
//     ever on the wire;
//   · #8363: a SAML body's IdP metadata (URL or document) is read through the shared path and fills
//     what the body did not pass, and the answer is the stored row with Alethia's and the IdP's
//     details.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ID = "44444444-4444-4444-8444-444444444444";
const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	register: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
	readMetadata: vi.fn(),
	rows: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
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
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.acme.test" }) }));
vi.mock("@/lib/sso/provider-writes", () => ({
	registerSsoProviderAs: h.register,
	updateSsoProviderAs: h.update,
	deleteSsoProviderAs: h.remove,
	readSamlIdpMetadataAs: h.readMetadata,
}));

import { DELETE, PATCH } from "@/app/api/cli/sso/[id]/route";
import { POST } from "@/app/api/cli/sso/route";

/** The stored provider the write path answers with. */
const STORED = {
	id: ID,
	providerId: "okta",
	organizationId: ACTOR.orgId,
	domain: "acme.com",
	issuer: "https://acme.okta.com",
	type: "oidc" as const,
	domainVerified: false,
};

/** The stored OIDC row the route reads back after a write. */
const OIDC_ROW = {
	id: ID,
	providerId: "okta",
	organizationId: ACTOR.orgId,
	domain: "acme.com",
	issuer: "https://acme.okta.com",
	oidcConfig: JSON.stringify({ clientId: "0oa1", clientSecret: "s3cret" }),
	samlConfig: null,
	domainVerified: false,
};

/** The stored SAML row: our SP entity id as issuer, the IdP's id in its config. */
const SAML_ROW = {
	...OIDC_ROW,
	providerId: "adfs",
	issuer: "https://console.acme.test/api/auth/sso/saml2/sp/metadata?providerId=adfs",
	oidcConfig: null,
	samlConfig: JSON.stringify({ entryPoint: "https://adfs.acme.com/sso", cert: "not-a-cert", idpMetadata: { entityID: "urn:adfs" } }),
};

/** The OIDC provider on the wire. */
const OIDC_WIRE = {
	id: ID,
	provider_type: "oidc",
	domain: "acme.com",
	issuer: "https://acme.okta.com",
	enabled: false,
	sp: { redirect_uri: "https://console.acme.test/api/auth/sso/callback/okta" },
	idp: { issuer: "https://acme.okta.com" },
};

/** A JSON request with `method` and `body`. */
function request(method: string, path: string, body?: unknown): Request {
	return new Request(`https://console.local${path}`, {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

/** The route context for the test provider. */
const params = () => ({ params: Promise.resolve({ id: ID }) });

/** A complete OIDC create body. */
const OIDC_BODY = {
	type: "oidc",
	provider_id: "okta",
	domain: "acme.com",
	issuer: "https://acme.okta.com",
	client_id: "0oa1",
	client_secret: "s3cret",
};

beforeEach(() => {
	vi.clearAllMocks();
	h.authorizeCli.mockResolvedValue({ actor: ACTOR, credential: "session" });
	h.rows = [OIDC_ROW];
});

describe("POST /api/cli/sso", () => {
	it("asks the PDP for manage_members and returns its refusal before the write path", async () => {
		h.authorizeCli.mockResolvedValue({ error: new Response(null, { status: 403 }) });
		const res = await POST(request("POST", "/api/cli/sso", OIDC_BODY));
		expect(res.status).toBe(403);
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.register).not.toHaveBeenCalled();
	});

	it("registers an OIDC provider and answers 201 with the record to publish, and no secret", async () => {
		h.register.mockResolvedValue({
			ok: true,
			value: { provider: STORED, domainVerification: { record: "_alethia-sso-okta", token: "tok-1" } },
		});
		const res = await POST(request("POST", "/api/cli/sso", { ...OIDC_BODY, mapping_email: "upn" }));
		expect(res.status).toBe(201);
		const body: unknown = await res.json();
		expect(body).toEqual({ sso_provider: OIDC_WIRE, domain_verification: { record: "_alethia-sso-okta", token: "tok-1" } });
		expect(JSON.stringify(body)).not.toContain("s3cret");
		expect(h.register).toHaveBeenCalledWith(ACTOR, {
			providerId: "okta",
			issuer: "https://acme.okta.com",
			domain: "acme.com",
			settings: { type: "oidc", clientId: "0oa1", clientSecret: "s3cret", mapping: { email: "upn", name: undefined } },
		});
	});

	it("passes a SAML provider's sign-on URL, certificate and IdP entity id, and answers Alethia's details", async () => {
		h.register.mockResolvedValue({
			ok: true,
			value: { provider: { ...STORED, type: "saml" }, domainVerification: { record: "r", token: "t" } },
		});
		h.rows = [SAML_ROW];
		const res = await POST(
			request("POST", "/api/cli/sso", {
				type: "saml",
				provider_id: "adfs",
				domain: "acme.com",
				entry_point: "https://adfs.acme.com/sso",
				cert: "MIIC",
				idp_entity_id: "urn:adfs",
			}),
		);
		expect(h.register.mock.calls[0]?.[1]).toEqual({
			providerId: "adfs",
			issuer: undefined,
			domain: "acme.com",
			settings: { type: "saml", entryPoint: "https://adfs.acme.com/sso", cert: "MIIC", idpEntityId: "urn:adfs", mapping: undefined },
		});
		const body: unknown = await res.json();
		expect(body).toMatchObject({
			sso_provider: {
				issuer: SAML_ROW.issuer,
				sp: {
					entity_id: SAML_ROW.issuer,
					acs_url: "https://console.acme.test/api/auth/sso/saml2/sp/acs/adfs",
					metadata_url: SAML_ROW.issuer,
				},
				idp: { entity_id: "urn:adfs", sso_url: "https://adfs.acme.com/sso" },
			},
		});
		expect(JSON.stringify(body)).not.toContain("not-a-cert");
	});

	it("reads a SAML body's IdP metadata URL and fills what the body did not pass", async () => {
		h.readMetadata.mockResolvedValue({
			ok: true,
			value: { entityId: "urn:okta", ssoUrl: "https://okta/sso", cert: "PEM", certificates: [] },
		});
		h.register.mockResolvedValue({
			ok: true,
			value: { provider: { ...STORED, type: "saml" }, domainVerification: { record: "r", token: "t" } },
		});
		h.rows = [SAML_ROW];
		await POST(
			request("POST", "/api/cli/sso", {
				type: "saml",
				provider_id: "okta",
				domain: "acme.com",
				idp_metadata_url: "https://okta/md",
				idp_entity_id: "urn:explicit",
			}),
		);
		expect(h.readMetadata).toHaveBeenCalledWith(ACTOR, { url: "https://okta/md" });
		expect(h.register.mock.calls[0]?.[1]).toMatchObject({
			settings: { type: "saml", entryPoint: "https://okta/sso", cert: "PEM", idpEntityId: "urn:explicit" },
		});
	});

	it("answers a metadata the reader refused with its sentence, and writes nothing", async () => {
		h.readMetadata.mockResolvedValue({ ok: false, refusal: { kind: "invalid", message: "not SAML metadata" } });
		const res = await POST(
			request("POST", "/api/cli/sso", { type: "saml", provider_id: "okta", domain: "acme.com", idp_metadata_xml: "<x/>" }),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "not SAML metadata" });
		expect(h.register).not.toHaveBeenCalled();
	});

	it.each([
		["a missing client secret", { ...OIDC_BODY, client_secret: undefined }, "client_secret"],
		["a SAML field on an OIDC provider", { ...OIDC_BODY, cert: "MIIC" }, "cert"],
		["a provider id with capitals", { ...OIDC_BODY, provider_id: "Okta" }, "provider_id"],
		["an unknown type", { ...OIDC_BODY, type: "ldap" }, "type"],
		["an OIDC provider with no issuer", { ...OIDC_BODY, issuer: undefined }, "issuer"],
		["SAML metadata on an OIDC provider", { ...OIDC_BODY, idp_metadata_url: "https://x" }, "idp_metadata_url"],
		[
			"a SAML provider with neither its values nor its metadata",
			{ type: "saml", provider_id: "okta", domain: "acme.com", idp_entity_id: "urn:x" },
			"entry_point",
		],
	])("answers %s with 400 naming the field, and writes nothing", async (_label, body, field) => {
		const res = await POST(request("POST", "/api/cli/sso", body));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: expect.stringContaining(field) });
		expect(h.register).not.toHaveBeenCalled();
	});

	it("answers a body that is not JSON with 400", async () => {
		const res = await POST(
			new Request("https://console.local/api/cli/sso", { method: "POST", body: "not json" }),
		);
		expect(res.status).toBe(400);
	});

	it.each([
		["forbidden", 403],
		["not-entitled", 403],
		["invalid", 400],
		["conflict", 409],
	] as const)("answers a %s refusal with %i and its sentence", async (kind, status) => {
		h.register.mockResolvedValue({ ok: false, refusal: { kind, message: `refused: ${kind}` } });
		const res = await POST(request("POST", "/api/cli/sso", OIDC_BODY));
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ error: `refused: ${kind}` });
	});

	it("answers a failure of the write path with 500", async () => {
		h.register.mockRejectedValue(new Error("db down"));
		const res = await POST(request("POST", "/api/cli/sso", OIDC_BODY));
		expect(res.status).toBe(500);
	});
});

describe("PATCH /api/cli/sso/:id", () => {
	it("returns the PDP's refusal before the write path", async () => {
		h.authorizeCli.mockResolvedValue({ error: new Response(null, { status: 401 }) });
		const res = await PATCH(request("PATCH", `/api/cli/sso/${ID}`, { domain: "acme.io" }), params());
		expect(res.status).toBe(401);
		expect(h.update).not.toHaveBeenCalled();
	});

	it("sends only the fields given, each protocol's in its own section, and answers the saved provider", async () => {
		h.update.mockResolvedValue({ ok: true, value: { ...STORED, domain: "acme.io" } });
		const res = await PATCH(
			request("PATCH", `/api/cli/sso/${ID}`, { domain: "acme.io", client_secret: "new", mapping_name: "displayName" }),
			params(),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ sso_provider: OIDC_WIRE });
		expect(h.update).toHaveBeenCalledWith(ACTOR, ID, {
			domain: "acme.io",
			mapping: { email: undefined, name: "displayName" },
			oidc: { clientId: undefined, clientSecret: "new" },
		});
	});

	it("puts the SAML fields in the SAML section", async () => {
		h.update.mockResolvedValue({ ok: true, value: { ...STORED, type: "saml" } });
		await PATCH(request("PATCH", `/api/cli/sso/${ID}`, { cert: "NEW", idp_entity_id: "urn:x" }), params());
		expect(h.update.mock.calls[0]?.[2]).toEqual({ saml: { entryPoint: undefined, cert: "NEW", idpEntityId: "urn:x" } });
	});

	it("refuses an unknown field with 400", async () => {
		const res = await PATCH(request("PATCH", `/api/cli/sso/${ID}`, { provider_id: "renamed" }), params());
		expect(res.status).toBe(400);
		expect(h.update).not.toHaveBeenCalled();
	});

	it.each([
		["not-found", 404],
		["conflict", 409],
		["invalid", 400],
	] as const)("answers a %s refusal with %i", async (kind, status) => {
		h.update.mockResolvedValue({ ok: false, refusal: { kind, message: kind } });
		const res = await PATCH(request("PATCH", `/api/cli/sso/${ID}`, { domain: "x.io" }), params());
		expect(res.status).toBe(status);
	});

	it("answers a failure of the write path with 500", async () => {
		h.update.mockRejectedValue(new Error("db down"));
		const res = await PATCH(request("PATCH", `/api/cli/sso/${ID}`, { domain: "x.io" }), params());
		expect(res.status).toBe(500);
	});
});

describe("DELETE /api/cli/sso/:id", () => {
	it("returns the PDP's refusal before the write path", async () => {
		h.authorizeCli.mockResolvedValue({ error: new Response(null, { status: 403 }) });
		const res = await DELETE(request("DELETE", `/api/cli/sso/${ID}`), params());
		expect(res.status).toBe(403);
		expect(h.remove).not.toHaveBeenCalled();
	});

	it("removes the provider named by the path, as the caller", async () => {
		h.remove.mockResolvedValue({ ok: true, value: { id: ID, providerId: "okta", domain: "acme.com" } });
		const res = await DELETE(request("DELETE", `/api/cli/sso/${ID}`), params());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(h.remove).toHaveBeenCalledWith(ACTOR, ID);
	});

	it("answers a provider of another org with 404", async () => {
		h.remove.mockResolvedValue({ ok: false, refusal: { kind: "not-found", message: "Provider not found" } });
		const res = await DELETE(request("DELETE", `/api/cli/sso/${ID}`), params());
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Provider not found" });
	});

	it("answers a failure of the write path with 500", async () => {
		h.remove.mockRejectedValue(new Error("db down"));
		const res = await DELETE(request("DELETE", `/api/cli/sso/${ID}`), params());
		expect(res.status).toBe(500);
	});
});
