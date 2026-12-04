// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8363 — the SP URLs the settings page shows an IdP admin. Each expected string is the route
// @better-auth/sso 1.7.29 serves (`/sso/saml2/sp/acs/:providerId`, `/sso/saml2/sp/metadata` with a
// required `providerId` query, `/sso/callback/:providerId`), written out by hand rather than derived
// from the builder, so a builder that drops the provider id fails here.

import { describe, expect, it } from "vitest";
import { oidcRedirectUri, samlSpEntityId, samlSpUrls } from "@/lib/sso/sp-urls";

const ORIGIN = "https://console.example.com";

describe("samlSpUrls", () => {
	it("names the provider in the ACS path and the metadata query", () => {
		expect(samlSpUrls(ORIGIN, "acme-okta")).toEqual({
			acsUrl: "https://console.example.com/api/auth/sso/saml2/sp/acs/acme-okta",
			metadataUrl: "https://console.example.com/api/auth/sso/saml2/sp/metadata?providerId=acme-okta",
		});
	});

	it("does not double a trailing slash on the origin", () => {
		expect(samlSpUrls(`${ORIGIN}/`, "acme").acsUrl).toBe(
			"https://console.example.com/api/auth/sso/saml2/sp/acs/acme",
		);
	});

	it("encodes a provider id that is not URL-safe", () => {
		const urls = samlSpUrls(ORIGIN, "a b/c");
		expect(urls.acsUrl).toBe("https://console.example.com/api/auth/sso/saml2/sp/acs/a%20b%2Fc");
		expect(new URL(urls.metadataUrl).searchParams.get("providerId")).toBe("a b/c");
	});
});

describe("samlSpEntityId", () => {
	it("is the provider's SP metadata URL", () => {
		expect(samlSpEntityId(ORIGIN, "acme-okta")).toBe(
			"https://console.example.com/api/auth/sso/saml2/sp/metadata?providerId=acme-okta",
		);
	});
});

describe("oidcRedirectUri", () => {
	it("is the plugin's callback for the provider", () => {
		expect(oidcRedirectUri(ORIGIN, "acme-entra")).toBe(
			"https://console.example.com/api/auth/sso/callback/acme-entra",
		);
	});
});
