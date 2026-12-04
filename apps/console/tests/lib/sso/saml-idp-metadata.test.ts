// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8363 — reading an IdP's metadata for the provider sheet and the CLI, core's half: the caller and
// plan rules (a write's), the metadata URL fetched once through the outbound guard, the port asked
// to read the document, and each signing certificate summarised with the one to use picked. The
// document parser is the port's (ee/src/sso-ports/saml-metadata.test.ts).

import type { SsoPort, SsoSamlIdpMetadata } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";

const ORG = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";

/** A test certificate (CN=idp.example.test, O=Example IdP), DER in base64, valid until 2126. */
const CERT = "MIIBmDCCAT6gAwIBAgIUUrbQyYYvab1rshmkYYaouhA/YhUwCgYIKoZIzj0EAwIwMTEZMBcGA1UEAwwQaWRwLmV4YW1wbGUudGVzdDEUMBIGA1UECgwLRXhhbXBsZSBJZFAwIBcNMjYxMjA0MTA0MzM0WhgPMjEyNjExMTAxMDQzMzRaMDExGTAXBgNVBAMMEGlkcC5leGFtcGxlLnRlc3QxFDASBgNVBAoMC0V4YW1wbGUgSWRQMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEeQ/XY1j7Aucuw/lfaYtw+mTyQObYZGSnht6zPTNRyxH/Q+D4ohEsPirk+PbkOwOr16p868oTE8joyyADwGuQC6MyMDAwHQYDVR0OBBYEFOUHVKu91HSJ2lrvt1QYjosHLu/wMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgNfDDgm99p/lJSVejXUUY8Jq+L64Ol30Kgs2WVmCxDwECIQDs4VAcvBdv5Rtj6uXLGuqRp9WRvQAP2Vk6JL5n4O1wWA==";
/** A test certificate (CN=old.example.test), DER in base64, that expired on 1 Mar 2025. */
const EXPIRED = "MIIBajCCARCgAwIBAgIUC3C+tLbvGpsM/eA95na0Z2lCvPEwCgYIKoZIzj0EAwIwGzEZMBcGA1UEAwwQb2xkLmV4YW1wbGUudGVzdDAeFw0yNDAxMDEwMDAwMDBaFw0yNTAzMDEwMDAwMDBaMBsxGTAXBgNVBAMMEG9sZC5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQfKNL6Aiw4AfFNmqJIyeHeBVIb4lCH5qcw15zQ8AwgtvmT1jsEGLjkwafG1zvIiCBZOPrVTsKFeNjNAu8ZeVneozIwMDAdBgNVHQ4EFgQUyZI+AH2+aLcu3x6RIHkW3BDRHZYwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiB5ELHx6ogzCG5IqHxs8tXaFH7qEEfE/N34Pyh1Ocyz0QIhAJZDe+wbnYMkiUWzkiS7+7a3ugqZvPFSUQt1iDuOqe7m";
const pem = (b64: string) => `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;

const h = vi.hoisted(() => ({
	role: vi.fn<(userId: string, orgId: string) => Promise<string | null>>(),
	port: { current: null as SsoPort | null },
	safeFetch: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/team-membership", () => ({ activeMembershipRole: h.role }));
vi.mock("@/lib/enterprise", () => ({ getSsoPort: () => h.port.current }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: {} }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.acme.test" }) }));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/net/ssrf-guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/net/ssrf-guard")>()),
	safeFetch: h.safeFetch,
}));

import { preferredCertificate, summarizeSamlCertificate } from "@/lib/sso/certificate";
import { readSamlIdpMetadataAs, SSO_ADMIN_REQUIRED, SSO_UPSELL } from "@/lib/sso/provider-writes";
import { METADATA_IS_A_PAGE, METADATA_UNREACHABLE } from "@/lib/sso/saml-metadata";

const ACTOR: Actor = { userId: USER, orgId: ORG, credential: "session" };

/** A port whose `readSamlMetadata` answers `value` and records the document it was given. */
function readingPort(value: SsoSamlIdpMetadata) {
	const readSamlMetadata = vi.fn<SsoPort["readSamlMetadata"]>(async () => ({ ok: true, value }));
	const unused = async () => {
		throw new Error("not under test");
	};
	const port: SsoPort = {
		register: unused,
		update: unused,
		delete: unused,
		requestDomainVerification: unused,
		verifyDomain: unused,
		test: unused,
		readSamlMetadata,
	};
	return { port, readSamlMetadata };
}

/** A response with `body` as its text. */
function response(status: number, body: string, contentType = "application/samlmetadata+xml") {
	return new Response(body, { status, headers: { "content-type": contentType } });
}

const READ = { entityId: "http://www.okta.com/exk1", ssoUrl: "https://acme.okta.com/sso", certificates: [pem(EXPIRED), pem(CERT)] };

beforeEach(() => {
	vi.clearAllMocks();
	h.role.mockResolvedValue("owner");
	h.port.current = null;
});

describe("summarizeSamlCertificate", () => {
	it("names the subject, the SHA-256 fingerprint and the expiry, from PEM or bare base64", () => {
		const fromPem = summarizeSamlCertificate(pem(CERT), new Date("2026-12-04T00:00:00Z"));
		expect(fromPem).toMatchObject({ subject: "CN=idp.example.test · O=Example IdP", expired: false });
		expect(fromPem?.sha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
		expect(fromPem?.notAfter.startsWith("2126-")).toBe(true);
		expect(summarizeSamlCertificate(CERT)).toEqual(summarizeSamlCertificate(pem(CERT)));
	});

	it("marks an expired certificate, and answers null for text that is not one", () => {
		expect(summarizeSamlCertificate(EXPIRED)?.expired).toBe(true);
		expect(summarizeSamlCertificate("-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----")).toBeNull();
		expect(summarizeSamlCertificate("  ")).toBeNull();
	});
});

describe("preferredCertificate", () => {
	const at = (notAfter: string, expired = false) => ({ subject: notAfter, sha256: "", notAfter, expired });

	it("picks the live certificate valid longest, wherever the metadata lists it", () => {
		expect(preferredCertificate([at("2027-01-01T00:00:00.000Z"), at("2030-01-01T00:00:00.000Z"), at("2028-01-01T00:00:00.000Z")])?.notAfter).toBe(
			"2030-01-01T00:00:00.000Z",
		);
	});

	it("never prefers an expired certificate to a live one, and falls back to the first", () => {
		expect(preferredCertificate([at("2031-01-01T00:00:00.000Z", true), at("2027-01-01T00:00:00.000Z")])?.notAfter).toBe(
			"2027-01-01T00:00:00.000Z",
		);
		expect(preferredCertificate([at("a", true), at("b", true)])?.notAfter).toBe("a");
		expect(preferredCertificate([])).toBeNull();
	});
});

describe("readSamlIdpMetadataAs", () => {
	it("refuses a caller who is not an active owner or admin, and an instance with no port", async () => {
		h.role.mockResolvedValue("member");
		expect(await readSamlIdpMetadataAs(ACTOR, { xml: "<x/>" })).toEqual({
			ok: false,
			refusal: { kind: "forbidden", message: SSO_ADMIN_REQUIRED },
		});
		h.role.mockResolvedValue("admin");
		expect(await readSamlIdpMetadataAs(ACTOR, { xml: "<x/>" })).toEqual({
			ok: false,
			refusal: { kind: "not-entitled", message: SSO_UPSELL },
		});
	});

	it("reads an uploaded document through the port, for the caller's org, and picks the live certificate", async () => {
		const { port, readSamlMetadata } = readingPort(READ);
		h.port.current = port;
		const outcome = await readSamlIdpMetadataAs(ACTOR, { xml: "<EntityDescriptor/>" });
		expect(readSamlMetadata).toHaveBeenCalledWith({ organizationId: ORG, xml: "<EntityDescriptor/>" });
		expect(h.safeFetch).not.toHaveBeenCalled();
		expect(outcome.ok && outcome.value).toMatchObject({
			entityId: "http://www.okta.com/exk1",
			ssoUrl: "https://acme.okta.com/sso",
			cert: pem(CERT),
			certificates: [{ expired: true }, { expired: false, subject: "CN=idp.example.test · O=Example IdP" }],
		});
	});

	it("fetches a metadata URL once through the outbound guard and reads what it answered", async () => {
		const { port, readSamlMetadata } = readingPort(READ);
		h.port.current = port;
		h.safeFetch.mockResolvedValue(response(200, "<EntityDescriptor/>"));
		const outcome = await readSamlIdpMetadataAs(ACTOR, { url: "https://acme.okta.com/app/x/sso/saml/metadata" });
		expect(outcome.ok).toBe(true);
		expect(h.safeFetch).toHaveBeenCalledTimes(1);
		expect(h.safeFetch.mock.calls[0]?.[0]).toBe("https://acme.okta.com/app/x/sso/saml/metadata");
		expect(readSamlMetadata).toHaveBeenCalledWith({ organizationId: ORG, xml: "<EntityDescriptor/>" });
	});

	it.each([
		["an http URL, without fetching it", "http://acme.okta.com/metadata", null, METADATA_UNREACHABLE],
		["a URL carrying credentials, without fetching it", "https://u:p@acme.okta.com/metadata", null, METADATA_UNREACHABLE],
		["a sign-in page", "https://acme.okta.com/app/x/sso/saml", response(200, "<html></html>", "text/html; charset=utf-8"), METADATA_IS_A_PAGE],
		[
			"an error status",
			"https://acme.okta.com/missing",
			response(404, "not found"),
			"That address answered HTTP 404. Check it is your IdP's metadata URL.",
		],
	])("refuses %s", async (_label, url, answer, message) => {
		const { port, readSamlMetadata } = readingPort(READ);
		h.port.current = port;
		if (answer) h.safeFetch.mockResolvedValue(answer);
		expect(await readSamlIdpMetadataAs(ACTOR, { url })).toEqual({ ok: false, refusal: { kind: "invalid", message } });
		expect(h.safeFetch).toHaveBeenCalledTimes(answer ? 1 : 0);
		expect(readSamlMetadata).not.toHaveBeenCalled();
	});

	it("answers an address the guard refuses without naming what it resolved to", async () => {
		const { SsrfError } = await import("@/lib/net/ssrf-guard");
		h.port.current = readingPort(READ).port;
		h.safeFetch.mockRejectedValue(new SsrfError("resolved to 10.0.0.7"));
		expect(await readSamlIdpMetadataAs(ACTOR, { url: "https://intranet.acme.test/md" })).toEqual({
			ok: false,
			refusal: { kind: "invalid", message: METADATA_UNREACHABLE },
		});
	});

	it("passes the port's refusal of the document through with its sentence", async () => {
		const { port, readSamlMetadata } = readingPort(READ);
		readSamlMetadata.mockResolvedValue({ ok: false, refusal: { reason: "invalid", capability: "sso", message: "not metadata" } });
		h.port.current = port;
		expect(await readSamlIdpMetadataAs(ACTOR, { xml: "<x/>" })).toEqual({ ok: false, refusal: { kind: "invalid", message: "not metadata" } });
	});
});
