// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #9008 — the operator allowlist of OIDC issuers on a private network: its shape, that it is honoured
// only on a self-managed deployment, and the sign-in plugin that extends better-auth's trust predicate
// with it on the OIDC callback routes only.

import { describe, expect, it, vi } from "vitest";
import { OIDC_SIGN_IN_PATHS, extendTrust, privateIssuerSignInPlugin } from "@/lib/sso/private-issuer-plugin";
import {
	PRIVATE_ISSUERS_ENV,
	PrivateIssuersConfigError,
	decidePrivateIssuers,
	decidePrivateIssuersAtBoot,
	isPrivateIssuerUrl,
	parsePrivateIssuerOrigins,
	privateIssuerOrigins,
} from "@/lib/sso/private-issuers";

const logged = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: logged }));

describe("parsePrivateIssuerOrigins", () => {
	it("is empty when unset or blank", () => {
		expect(parsePrivateIssuerOrigins(undefined).size).toBe(0);
		expect(parsePrivateIssuerOrigins("").size).toBe(0);
		expect(parsePrivateIssuerOrigins(" , ,").size).toBe(0);
	});

	it("reads exact https origins, normalised the way URL.origin writes them", () => {
		const origins = parsePrivateIssuerOrigins(" https://IdP.Corp.example , https://localhost:8443/,https://kc.internal:443");
		expect([...origins]).toEqual(["https://idp.corp.example", "https://localhost:8443", "https://kc.internal"]);
	});

	it.each([
		["plain http", "http://idp.corp.example", "is not https"],
		["a wildcard", "https://*.corp.example", "wildcard"],
		["a path", "https://idp.corp.example/realms/x", "path"],
		["a query", "https://idp.corp.example?x=1", "path, a query or a fragment"],
		["a fragment", "https://idp.corp.example#x", "path, a query or a fragment"],
		["credentials", "https://u:p@idp.corp.example", "credentials"],
		["not a URL", "idp.corp.example", "is not a URL"],
	])("refuses an entry with %s, naming it", (_label, entry, reason) => {
		const parse = () => parsePrivateIssuerOrigins(`https://ok.example,${entry}`);
		expect(parse).toThrow(PrivateIssuersConfigError);
		expect(parse).toThrow(reason);
		expect(parse).toThrow(PRIVATE_ISSUERS_ENV);
	});
});

describe("decidePrivateIssuers", () => {
	it("is off when unset, whatever the deployment", () => {
		expect(decidePrivateIssuers(undefined, false)).toEqual({ kind: "off" });
		expect(decidePrivateIssuers("", true)).toEqual({ kind: "off" });
	});

	it("is ignored on a hosted deployment — even a malformed value is not read there", () => {
		expect(decidePrivateIssuers("https://idp.corp.example", true)).toEqual({ kind: "ignored-on-hosted" });
		expect(decidePrivateIssuers("http://nonsense/*", true)).toEqual({ kind: "ignored-on-hosted" });
	});

	it("is on, with the origins, on a self-managed deployment", () => {
		const decision = decidePrivateIssuers("https://idp.corp.example", false);
		expect(decision.kind).toBe("on");
		expect(decision.kind === "on" && [...decision.origins]).toEqual(["https://idp.corp.example"]);
	});

	it("throws for a malformed value on a self-managed deployment", () => {
		expect(() => decidePrivateIssuers("https://idp.corp.example/path", false)).toThrow(PrivateIssuersConfigError);
	});
});

describe("decidePrivateIssuersAtBoot", () => {
	it("warns when the variable is set on a hosted deployment", () => {
		logged.warn.mockClear();
		const decision = decidePrivateIssuersAtBoot({ ALETHIA_DEPLOYMENT_MODE: "hosted", [PRIVATE_ISSUERS_ENV]: "https://idp.corp.example" });
		expect(decision).toEqual({ kind: "ignored-on-hosted" });
		expect(logged.warn).toHaveBeenCalledWith(expect.stringContaining("ignored"), expect.anything());
	});

	it("says nothing when it is off", () => {
		logged.warn.mockClear();
		logged.info.mockClear();
		expect(decidePrivateIssuersAtBoot({ ALETHIA_DEPLOYMENT_MODE: "hosted" })).toEqual({ kind: "off" });
		expect(logged.warn).not.toHaveBeenCalled();
		expect(logged.info).not.toHaveBeenCalled();
	});

	it("throws for a malformed value, so instrumentation refuses to start", () => {
		expect(() => decidePrivateIssuersAtBoot({ [PRIVATE_ISSUERS_ENV]: "https://*.corp.example" })).toThrow(PrivateIssuersConfigError);
	});
});

describe("privateIssuerOrigins", () => {
	it("is empty on a hosted deployment, even with the variable set", () => {
		expect(privateIssuerOrigins({ ALETHIA_DEPLOYMENT_MODE: "hosted", [PRIVATE_ISSUERS_ENV]: "https://idp.corp.example" }).size).toBe(0);
	});

	it("is the listed origins on a self-managed deployment (declared or by default)", () => {
		expect([...privateIssuerOrigins({ [PRIVATE_ISSUERS_ENV]: "https://idp.corp.example" })]).toEqual(["https://idp.corp.example"]);
		expect(
			privateIssuerOrigins({ ALETHIA_DEPLOYMENT_MODE: "self-managed", [PRIVATE_ISSUERS_ENV]: "https://idp.corp.example" }).size,
		).toBe(1);
	});

	it("fails closed — empty, logged — on a malformed value", () => {
		logged.error.mockClear();
		expect(privateIssuerOrigins({ [PRIVATE_ISSUERS_ENV]: "http://idp.corp.example" }).size).toBe(0);
		expect(logged.error).toHaveBeenCalled();
	});
});

describe("isPrivateIssuerUrl", () => {
	const origins = new Set(["https://idp.corp.example", "https://localhost:8443"]);

	it("matches a URL on a listed origin, whatever its path", () => {
		expect(isPrivateIssuerUrl("https://idp.corp.example/realms/a/protocol/openid-connect/token", origins)).toBe(true);
		expect(isPrivateIssuerUrl("https://localhost:8443/realms/x/certs", origins)).toBe(true);
	});

	it.each([
		["another port", "https://idp.corp.example:8443/token"],
		["plain http", "http://idp.corp.example/token"],
		["a subdomain", "https://evil.idp.corp.example/token"],
		["a lookalike suffix", "https://idp.corp.example.evil.test/token"],
		["a userinfo trick", "https://idp.corp.example@evil.test/token"],
		["a relative path", "/token"],
	])("does not match %s", (_label, url) => {
		expect(isPrivateIssuerUrl(url, origins)).toBe(false);
	});

	it("matches nothing with an empty list", () => {
		expect(isPrivateIssuerUrl("https://idp.corp.example/x", new Set())).toBe(false);
	});
});

describe("the sign-in plugin", () => {
	const origins = new Set(["https://idp.corp.example"]);

	it("extends better-auth's predicate with the listed origins, and keeps its own answers", () => {
		const base = vi.fn((url: string) => url.startsWith("https://console.example"));
		const trust = extendTrust(base, origins);
		expect(trust("https://console.example/x")).toBe(true);
		expect(trust("https://idp.corp.example/token")).toBe(true);
		expect(trust("https://elsewhere.example/x")).toBe(false);
		expect(trust("https://idp.corp.example:444/token")).toBe(false);
	});

	it("passes better-auth's settings through to its own predicate", () => {
		const base = vi.fn((_url: string, _settings?: { allowRelativePaths: boolean }) => false);
		extendTrust(base, origins)("/relative", { allowRelativePaths: false });
		expect(base).toHaveBeenCalledWith("/relative", { allowRelativePaths: false });
	});

	it("never answers a redirect-trust question (one asked with settings) for a listed origin", () => {
		const trust = extendTrust(() => false, origins);
		expect(trust("https://idp.corp.example/token")).toBe(true);
		expect(trust("https://idp.corp.example/token", { allowRelativePaths: true })).toBe(false);
		expect(trust("https://idp.corp.example/token", { allowRelativePaths: false })).toBe(false);
	});

	it("runs on the three OIDC sign-in routes and no other", () => {
		const [hook] = privateIssuerSignInPlugin(origins).hooks.before;
		for (const path of OIDC_SIGN_IN_PATHS) expect(hook.matcher({ path })).toBe(true);
		for (const path of ["/sign-in/social", "/sso/saml2/sp/acs/:providerId", "/sso/saml2/callback/:providerId", "/callback/:id", "/sso/register", undefined]) {
			expect(hook.matcher({ path })).toBe(false);
		}
	});

	it("runs nowhere with an empty list", () => {
		const [hook] = privateIssuerSignInPlugin(new Set()).hooks.before;
		expect(hook.matcher({ path: "/sso/callback/:providerId" })).toBe(false);
	});
});
