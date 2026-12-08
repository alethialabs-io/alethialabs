// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #9008 — the sign-in half of the private-issuer allowlist, through a REAL better-auth instance: the
// before-hook's context override must reach the endpoint's own `ctx.context.isTrustedOrigin` on the
// OIDC callback route (where @better-auth/sso reads it before fetching the token and JWKS endpoints),
// must leave every other route's predicate exactly as better-auth built it, and must not leak into the
// shared auth context, so the next request on any route sees the unextended predicate again.
//
// Stand-in endpoints at the plugin's paths report what the predicate answers; the real SSO plugin's
// callback needs a provider, a state and an IdP, which the e2e (flows/sso-oidc.spec.ts) supplies.

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint } from "better-auth/api";
import { describe, expect, it } from "vitest";
import { privateIssuerSignInPlugin } from "@/lib/sso/private-issuer-plugin";

const IDP_URL = "https://idp.corp.example/realms/acme/protocol/openid-connect/token";
const BASE = "http://localhost:3000";

/** Answers whether this request's trust predicate accepts the listed IdP and an unlisted host. */
function probe(path: string) {
	return createAuthEndpoint(path, { method: "GET" }, async (ctx) =>
		ctx.json({
			idp: ctx.context.isTrustedOrigin(IDP_URL),
			unlisted: ctx.context.isTrustedOrigin("https://evil.example/x"),
			own: ctx.context.isTrustedOrigin(`${BASE}/dashboard`),
		}),
	);
}

/** A better-auth instance with the stand-in endpoints, and the allowlist plugin when `origins` is given. */
function instance(origins?: ReadonlySet<string>) {
	const probes = {
		id: "probes",
		endpoints: {
			probeCallback: probe("/sso/callback/:providerId"),
			probeSharedCallback: probe("/sso/callback"),
			probeSignIn: probe("/sign-in/sso"),
			probeSaml: probe("/sso/saml2/sp/acs/:providerId"),
		},
	};
	return betterAuth({
		baseURL: BASE,
		secret: "private-issuer-plugin-test-secret-0123456789",
		database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
		trustedOrigins: [BASE],
		plugins: origins ? [probes, privateIssuerSignInPlugin(origins)] : [probes],
	});
}

/** GETs `path` and returns the probe's answer. */
async function ask(auth: ReturnType<typeof instance>, path: string): Promise<{ idp: boolean; unlisted: boolean; own: boolean }> {
	const response = await auth.handler(new Request(`${BASE}/api/auth${path}`));
	expect(response.status).toBe(200);
	return response.json();
}

describe("the private-issuer sign-in plugin, in a real better-auth instance", () => {
	const listed = new Set(["https://idp.corp.example"]);

	it.each(["/sso/callback/corp-oidc", "/sso/callback"])("extends the predicate on %s", async (path) => {
		const auth = instance(listed);
		expect(await ask(auth, path)).toEqual({ idp: true, unlisted: false, own: true });
	});

	it.each(["/sign-in/sso", "/sso/saml2/sp/acs/corp-saml"])("leaves %s exactly as better-auth built it", async (path) => {
		const auth = instance(listed);
		expect(await ask(auth, path)).toEqual({ idp: false, unlisted: false, own: true });
	});

	it("does not leak into the shared context: a later request elsewhere sees the plain predicate", async () => {
		const auth = instance(listed);
		await ask(auth, "/sso/callback/corp-oidc");
		expect(await ask(auth, "/sign-in/sso")).toEqual({ idp: false, unlisted: false, own: true });
		const context = await auth.$context;
		expect(context.isTrustedOrigin(IDP_URL)).toBe(false);
	});

	it("without the plugin, the callback refuses the IdP — the behaviour it exists to change", async () => {
		expect(await ask(instance(), "/sso/callback/corp-oidc")).toEqual({ idp: false, unlisted: false, own: true });
	});
});
