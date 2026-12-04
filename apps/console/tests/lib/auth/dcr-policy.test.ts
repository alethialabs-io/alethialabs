// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Dynamic Client Registration policy as a function (#8777). The wiring into the real provider
// is pinned by tests/lib/auth/oauth-dynamic-registration.test.ts; this file covers the edges of
// each rule that are cheaper to state here.

import { describe, expect, it } from "vitest";
import { MAX_CLIENT_NAME_LENGTH, checkRegistration, isAllowedRedirectUri } from "@/lib/auth/dcr-policy";

const valid = { client_name: "App", redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "none" };

describe("isAllowedRedirectUri", () => {
	it("allows https anywhere and http only on an exact loopback host", () => {
		for (const ok of ["https://app.example/cb", "http://127.0.0.1:4000/cb", "http://localhost/cb", "http://[::1]:9/cb"]) {
			expect(isAllowedRedirectUri(ok)).toBe(true);
		}
	});

	it("refuses look-alike loopback hosts, other schemes and non-strings", () => {
		for (const bad of [
			"http://localhost.evil.example/cb",
			"http://127.0.0.1.nip.io/cb",
			"http://10.0.0.1/cb",
			"ftp://app.example/cb",
			"com.example.app:/cb",
			"not a url",
			42,
			null,
		]) {
			expect(isAllowedRedirectUri(bad)).toBe(false);
		}
	});
});

describe("checkRegistration", () => {
	it("passes a public client through and fills in an omitted auth method as none", () => {
		expect(checkRegistration(valid)).toEqual({ ok: true, body: valid });
		const { token_endpoint_auth_method: _omitted, ...rest } = valid;
		expect(checkRegistration(rest)).toEqual({ ok: true, body: valid });
	});

	it("refuses a body that is not an object", () => {
		for (const raw of [null, "x", [valid]]) {
			expect(checkRegistration(raw)).toMatchObject({ ok: false, refusal: { error: "invalid_client_metadata" } });
		}
	});

	it("refuses a missing or empty redirect_uris", () => {
		for (const redirect_uris of [undefined, []]) {
			expect(checkRegistration({ ...valid, redirect_uris })).toMatchObject({ ok: false, refusal: { error: "invalid_redirect_uri" } });
		}
	});

	it("refuses one bad redirect URI among good ones", () => {
		expect(checkRegistration({ ...valid, redirect_uris: ["https://app.example/cb", "http://app.example/cb"] })).toMatchObject({
			ok: false,
			refusal: { error: "invalid_redirect_uri" },
		});
	});

	it("allows only the authorization_code and refresh_token grants", () => {
		expect(checkRegistration({ ...valid, grant_types: ["authorization_code", "refresh_token"] }).ok).toBe(true);
		for (const grant_types of [["client_credentials"], ["implicit"], "authorization_code", [1]]) {
			expect(checkRegistration({ ...valid, grant_types })).toMatchObject({ ok: false, refusal: { error: "invalid_client_metadata" } });
		}
	});

	it("refuses metadata that would make the server call a client-chosen URL", () => {
		for (const field of ["backchannel_logout_uri", "backchannel_logout_session_required", "jwks_uri", "jwks"]) {
			expect(checkRegistration({ ...valid, [field]: "https://app.example/x" }).ok).toBe(false);
		}
	});

	it("bounds client_name and requires https display links", () => {
		expect(checkRegistration({ ...valid, client_name: "a".repeat(MAX_CLIENT_NAME_LENGTH) }).ok).toBe(true);
		expect(checkRegistration({ ...valid, client_name: "a".repeat(MAX_CLIENT_NAME_LENGTH + 1) }).ok).toBe(false);
		expect(checkRegistration({ ...valid, client_name: 7 }).ok).toBe(false);
		expect(checkRegistration({ ...valid, client_uri: "https://app.example", logo_uri: "https://app.example/l.png" }).ok).toBe(true);
		for (const field of ["client_uri", "logo_uri", "tos_uri", "policy_uri"]) {
			expect(checkRegistration({ ...valid, [field]: "http://app.example" }).ok).toBe(false);
			expect(checkRegistration({ ...valid, [field]: "javascript:alert(1)" }).ok).toBe(false);
		}
	});
});
