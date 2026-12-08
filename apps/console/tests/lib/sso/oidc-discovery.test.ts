// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8362 — OIDC discovery of a customer's own IdP, through the outbound guard and never through the
// authentication server's trusted origins. The network is stood in for at the GUARD'S boundary (its
// DNS lookup and its undici fetch), so the real guard — https only, every resolved address public,
// every redirect hop re-checked — runs on every case here.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { OIDC_DISCOVERY_MAX_BYTES, discoverOidcProvider, issuerRefusal } from "@/lib/sso/oidc-discovery";
import { UNREACHABLE_DESTINATION } from "@/lib/net/ssrf-guard";
import { PRIVATE_ISSUER_HINT } from "@/lib/sso/private-issuers";

/** The guard's refusal as a self-managed instance words it: the allowlist is named (#9008). */
const REFUSED = `${UNREACHABLE_DESTINATION} ${PRIVATE_ISSUER_HINT}`;

const net = vi.hoisted(() => {
	const fetched: string[] = [];
	return {
		/** What each host resolves to. A host missing here does not resolve. */
		hosts: new Map<string, string[]>(),
		/** What each URL answers. */
		routes: new Map<string, () => Response>(),
		/** Every URL the guard let through to the socket, in order. */
		fetched,
	};
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("node:dns/promises", () => {
	const lookup = async (host: string) => {
		const addresses = net.hosts.get(host);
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
			net.fetched.push(url);
			const route = net.routes.get(url);
			return route ? route() : new Response("not found", { status: 404 });
		},
	};
});

/** A public address (outside every range the guard refuses). */
const PUBLIC = "93.184.216.34";

const ISSUER = "https://acme.okta.example";
const WELL_KNOWN = `${ISSUER}/.well-known/openid-configuration`;

/** A complete discovery document for `issuer`, endpoints on the issuer's own host. */
function documentFor(issuer: string, patch: { [member: string]: unknown } = {}) {
	return {
		issuer,
		authorization_endpoint: `${issuer}/oauth2/v1/authorize`,
		token_endpoint: `${issuer}/oauth2/v1/token`,
		jwks_uri: `${issuer}/oauth2/v1/keys`,
		userinfo_endpoint: `${issuer}/oauth2/v1/userinfo`,
		token_endpoint_auth_methods_supported: ["client_secret_basic", "private_key_jwt"],
		...patch,
	};
}

/** Serves `body` as JSON at `url`. */
function serve(url: string, body: unknown) {
	net.routes.set(url, () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}

beforeEach(() => {
	net.hosts.clear();
	net.routes.clear();
	net.fetched.length = 0;
	net.hosts.set("acme.okta.example", [PUBLIC]);
});

describe("an external identity provider", () => {
	it("is discovered from its own issuer, with every endpoint validated, and no trusted-origin list involved", async () => {
		serve(WELL_KNOWN, documentFor(ISSUER));
		const result = await discoverOidcProvider(ISSUER);
		expect(result).toEqual({
			ok: true,
			config: {
				issuer: ISSUER,
				discoveryEndpoint: WELL_KNOWN,
				authorizationEndpoint: `${ISSUER}/oauth2/v1/authorize`,
				tokenEndpoint: `${ISSUER}/oauth2/v1/token`,
				jwksEndpoint: `${ISSUER}/oauth2/v1/keys`,
				userInfoEndpoint: `${ISSUER}/oauth2/v1/userinfo`,
				tokenEndpointAuthentication: "client_secret_basic",
			},
		});
		expect(net.fetched).toEqual([WELL_KNOWN]);
	});

	it("follows a redirect to another public https address through the same guard", async () => {
		net.hosts.set("login.example", [PUBLIC]);
		net.routes.set(WELL_KNOWN, () => new Response(null, { status: 302, headers: { location: "https://login.example/oidc" } }));
		serve("https://login.example/oidc", documentFor(ISSUER));
		const result = await discoverOidcProvider(ISSUER);
		expect(result.ok).toBe(true);
		expect(net.fetched).toEqual([WELL_KNOWN, "https://login.example/oidc"]);
	});

	it("reads an issuer with a path and a trailing slash the way the plugin does, and matches it exactly", async () => {
		const issuer = "https://acme.okta.example/tenant/";
		serve("https://acme.okta.example/tenant/.well-known/openid-configuration", documentFor(issuer, { token_endpoint: "token" }));
		const result = await discoverOidcProvider(issuer);
		expect(result).toMatchObject({
			ok: true,
			config: {
				issuer,
				discoveryEndpoint: "https://acme.okta.example/tenant/.well-known/openid-configuration",
				// A relative endpoint is read under the issuer's path, as the plugin's normalizeUrl reads it.
				tokenEndpoint: "https://acme.okta.example/tenant/token",
			},
		});
	});

	it("leaves out a userinfo endpoint the document does not name", async () => {
		serve(WELL_KNOWN, documentFor(ISSUER, { userinfo_endpoint: undefined }));
		const result = await discoverOidcProvider(ISSUER);
		expect(result.ok && result.config).not.toHaveProperty("userInfoEndpoint");
	});
});

describe("what is refused", () => {
	it("an issuer on a private address, before any request is sent — without naming the address", async () => {
		net.hosts.set("idp.corp.example", ["10.0.4.7"]);
		const result = await discoverOidcProvider("https://idp.corp.example");
		expect(result).toEqual({ ok: false, message: `OIDC discovery failed: ${REFUSED}` });
		expect(net.fetched).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("10.0.4.7");
	});

	it.each([
		["loopback", "127.0.0.1"],
		["the cloud metadata address", "169.254.169.254"],
		["an IPv6 unique-local address", "fd00::1"],
	])("an issuer that resolves to %s", async (_label, address) => {
		net.hosts.set("idp.corp.example", [address]);
		const result = await discoverOidcProvider("https://idp.corp.example");
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([]);
	});

	it("a redirect to a private address, which is never fetched", async () => {
		net.hosts.set("internal.example", ["169.254.169.254"]);
		net.routes.set(WELL_KNOWN, () => new Response(null, { status: 302, headers: { location: "https://internal.example/latest/meta-data" } }));
		const result = await discoverOidcProvider(ISSUER);
		expect(result).toEqual({ ok: false, message: `OIDC discovery failed: ${REFUSED}` });
		expect(net.fetched).toEqual([WELL_KNOWN]);
	});

	it("a redirect to plain http", async () => {
		net.routes.set(WELL_KNOWN, () => new Response(null, { status: 301, headers: { location: "http://acme.okta.example/x" } }));
		const result = await discoverOidcProvider(ISSUER);
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([WELL_KNOWN]);
	});

	it.each([
		["token endpoint", "token_endpoint"],
		["JWKS endpoint", "jwks_uri"],
		["userinfo endpoint", "userinfo_endpoint"],
		["authorization endpoint", "authorization_endpoint"],
	])("a document whose %s points at a private address — without naming the address", async (name, member) => {
		net.hosts.set("internal.example", ["192.168.1.20"]);
		serve(WELL_KNOWN, documentFor(ISSUER, { [member]: "https://internal.example/x" }));
		const result = await discoverOidcProvider(ISSUER);
		expect(result).toEqual({ ok: false, message: `The OIDC provider's ${name} is not usable. ${REFUSED}` });
		expect(JSON.stringify(result)).not.toContain("192.168.1.20");
	});

	it("a document whose endpoint is plain http", async () => {
		serve(WELL_KNOWN, documentFor(ISSUER, { token_endpoint: "http://acme.okta.example/token" }));
		expect(await discoverOidcProvider(ISSUER)).toEqual({
			ok: false,
			message: "Invalid OIDC endpoint URL: the token endpoint must be an https URL",
		});
	});

	it("a document naming another issuer (OIDC Discovery §4.3)", async () => {
		serve(WELL_KNOWN, documentFor("https://evil.example"));
		const result = await discoverOidcProvider(ISSUER);
		expect(result).toEqual({
			ok: false,
			message: `OIDC issuer mismatch: the discovery document names "https://evil.example", not "${ISSUER}"`,
		});
	});

	it("a document whose issuer differs only by a trailing slash", async () => {
		serve(WELL_KNOWN, documentFor(`${ISSUER}/`));
		const result = await discoverOidcProvider(ISSUER);
		expect(result).toMatchObject({ ok: false, message: expect.stringContaining("OIDC issuer mismatch") });
	});

	it("a document missing a required endpoint, named", async () => {
		serve(WELL_KNOWN, documentFor(ISSUER, { jwks_uri: undefined, token_endpoint: "" }));
		expect(await discoverOidcProvider(ISSUER)).toEqual({
			ok: false,
			message: "OIDC discovery document is missing required fields: token_endpoint, jwks_uri",
		});
	});

	it.each([
		["not JSON", "<html>", "the document is not JSON"],
		["a JSON array", "[]", "the document is not a JSON object"],
		["a member of the wrong type", JSON.stringify({ issuer: 7 }), "a member has the wrong type"],
	])("a document that is %s", async (_label, body, reason) => {
		net.routes.set(WELL_KNOWN, () => new Response(body, { status: 200 }));
		expect(await discoverOidcProvider(ISSUER)).toEqual({ ok: false, message: `OIDC discovery returned invalid data: ${reason}` });
	});

	it("a document larger than the cap", async () => {
		const padding = "x".repeat(OIDC_DISCOVERY_MAX_BYTES);
		serve(WELL_KNOWN, documentFor(ISSUER, { padding }));
		expect(await discoverOidcProvider(ISSUER)).toEqual({
			ok: false,
			message: "OIDC discovery returned invalid data: the document is larger than 256 KiB",
		});
	});

	it("an issuer with no discovery document, in the plugin's words", async () => {
		const result = await discoverOidcProvider(ISSUER);
		expect(result).toMatchObject({ ok: false, message: expect.stringContaining("OIDC discovery endpoint not found") });
	});

	it("a discovery endpoint that fails", async () => {
		net.routes.set(WELL_KNOWN, () => new Response("oops", { status: 503 }));
		expect(await discoverOidcProvider(ISSUER)).toEqual({
			ok: false,
			message: "OIDC discovery failed: the discovery endpoint answered HTTP 503",
		});
	});

	it("an issuer that does not resolve", async () => {
		const result = await discoverOidcProvider("https://nowhere.example");
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([]);
	});
});

describe("the issuer's own form, before any request", () => {
	it.each([
		["not a URL", "acme", "The issuer must be a URL"],
		["plain http", "http://acme.okta.example", "The issuer of an OIDC provider must be an https URL"],
		["with a query", "https://acme.okta.example/?tenant=1", "The issuer of an OIDC provider must not carry a query or a fragment"],
		["with a fragment", "https://acme.okta.example/#x", "The issuer of an OIDC provider must not carry a query or a fragment"],
		["with credentials", "https://u:p@acme.okta.example", "The issuer of an OIDC provider must not carry credentials"],
	])("refuses an issuer that is %s", async (_label, issuer, message) => {
		expect(issuerRefusal(issuer)).toBe(message);
		expect(await discoverOidcProvider(issuer)).toEqual({ ok: false, message });
		expect(net.fetched).toEqual([]);
	});

	it("accepts an https issuer with a path", () => {
		expect(issuerRefusal("https://login.microsoftonline.com/tenant-id/v2.0")).toBeNull();
	});
});

// #9008 — the operator's allowlist of private issuer origins (ALETHIA_SSO_PRIVATE_ISSUERS). It relaxes
// the public-address check for exactly the listed origins; every other check still runs.
describe("an issuer on a private network the operator listed", () => {
	const INTERNAL = "https://idp.corp.example";
	const INTERNAL_WELL_KNOWN = `${INTERNAL}/.well-known/openid-configuration`;
	const LISTED: ReadonlySet<string> = new Set([INTERNAL]);

	beforeEach(() => {
		net.hosts.set("idp.corp.example", ["10.0.4.7"]);
	});

	it("is discovered, every endpoint on the listed origin accepted", async () => {
		serve(INTERNAL_WELL_KNOWN, documentFor(INTERNAL));
		const result = await discoverOidcProvider(INTERNAL, LISTED);
		expect(result).toMatchObject({ ok: true, config: { issuer: INTERNAL, tokenEndpoint: `${INTERNAL}/oauth2/v1/token` } });
		expect(net.fetched).toEqual([INTERNAL_WELL_KNOWN]);
	});

	it("accepts a loopback IdP on a listed origin with its port (the CI Keycloak's shape)", async () => {
		const local = "https://localhost:8443/realms/alethia-e2e";
		net.hosts.set("localhost", ["127.0.0.1"]);
		serve(`${local}/.well-known/openid-configuration`, documentFor(local));
		const result = await discoverOidcProvider(local, new Set(["https://localhost:8443"]));
		expect(result.ok).toBe(true);
	});

	it("is still refused when it is not listed — the default", async () => {
		const result = await discoverOidcProvider(INTERNAL);
		expect(result).toEqual({ ok: false, message: `OIDC discovery failed: ${REFUSED}` });
		expect(net.fetched).toEqual([]);
	});

	it("is refused when only another port of the host is listed (exact origin, not host)", async () => {
		const result = await discoverOidcProvider(INTERNAL, new Set(["https://idp.corp.example:8443"]));
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([]);
	});

	it("is refused when only a parent domain is listed (no suffix match)", async () => {
		const result = await discoverOidcProvider(INTERNAL, new Set(["https://corp.example"]));
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([]);
	});

	it.each([
		["the cloud metadata address", "169.254.169.254"],
		["an IPv6 link-local address", "fe80::1"],
		["the unspecified address", "0.0.0.0"],
	])("is refused when a listed origin resolves to %s, which no IdP lives at", async (_label, address) => {
		net.hosts.set("idp.corp.example", [address]);
		const result = await discoverOidcProvider(INTERNAL, LISTED);
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([]);
		expect(JSON.stringify(result)).not.toContain(address);
	});

	it("refuses a document whose endpoint is on an unlisted private origin", async () => {
		net.hosts.set("other.corp.example", ["10.0.9.9"]);
		serve(INTERNAL_WELL_KNOWN, documentFor(INTERNAL, { token_endpoint: "https://other.corp.example/token" }));
		const result = await discoverOidcProvider(INTERNAL, LISTED);
		expect(result).toEqual({ ok: false, message: `The OIDC provider's token endpoint is not usable. ${REFUSED}` });
	});

	it("refuses a redirect from the listed origin to an unlisted private one, which is never fetched", async () => {
		net.hosts.set("other.corp.example", ["10.0.9.9"]);
		net.routes.set(INTERNAL_WELL_KNOWN, () => new Response(null, { status: 302, headers: { location: "https://other.corp.example/x" } }));
		const result = await discoverOidcProvider(INTERNAL, LISTED);
		expect(result.ok).toBe(false);
		expect(net.fetched).toEqual([INTERNAL_WELL_KNOWN]);
	});

	it("still requires https, and still matches the document's issuer exactly", async () => {
		expect(await discoverOidcProvider("http://idp.corp.example", LISTED)).toEqual({
			ok: false,
			message: "The issuer of an OIDC provider must be an https URL",
		});
		serve(INTERNAL_WELL_KNOWN, documentFor(`${INTERNAL}/`));
		const mismatch = await discoverOidcProvider(INTERNAL, LISTED);
		expect(mismatch.ok).toBe(false);
	});

	it("leaves a public issuer exactly as it was", async () => {
		serve(WELL_KNOWN, documentFor(ISSUER));
		expect((await discoverOidcProvider(ISSUER, LISTED)).ok).toBe(true);
	});
});
