// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #9008 — the sign-in half of the private-issuer allowlist, through a REAL better-auth instance: the
// before-hook's context override must reach the endpoint's own `ctx.context.isTrustedOrigin` on the
// OIDC sign-in routes (where @better-auth/sso reads it before checking and fetching the token and JWKS
// endpoints), must never make a listed origin a trusted REDIRECT target — the real origin-check
// middleware still refuses one as a callbackURL on /sign-in/sso — must leave every other route's
// predicate exactly as better-auth built it, and must not leak into the shared auth context.
//
// Stand-in endpoints at the plugin's paths report what the predicate answers; the real SSO plugin's
// sign-in needs a provider, a state and an IdP, which the e2e (flows/sso-oidc.spec.ts) supplies.

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint, originCheck } from "better-auth/api";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { privateIssuerSignInPlugin } from "@/lib/sso/private-issuer-plugin";

const IDP_URL = "https://idp.corp.example/realms/acme/protocol/openid-connect/token";
const BASE = "http://localhost:3000";

/** Answers whether this request's trust predicate accepts the listed IdP and an unlisted host. */
function probe(path: string) {
	return createAuthEndpoint(path, { method: "GET" }, async (ctx) =>
		ctx.json({
			idp: ctx.context.isTrustedOrigin(IDP_URL),
			idpAsRedirect: ctx.context.isTrustedOrigin(IDP_URL, { allowRelativePaths: false }),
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
			probeSaml: probe("/sso/saml2/sp/acs/:providerId"),
			probeSocial: probe("/sign-in/social"),
			// The SSO plugin's sign-in route, with the same origin check on its callbackURL that
			// better-auth applies to every sign-in body.
			probeSignIn: createAuthEndpoint(
				"/sign-in/sso",
				{ method: "POST", body: z.object({ callbackURL: z.string() }), use: [originCheck((c) => c.body.callbackURL)] },
				async (ctx) => ctx.json({ idp: ctx.context.isTrustedOrigin(IDP_URL) }),
			),
		},
	};
	return betterAuth({
		baseURL: BASE,
		secret: "private-issuer-plugin-test-secret-0123456789",
		database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
		trustedOrigins: [BASE],
		// better-auth skips its origin check under NODE_ENV=test by default; this test is about that check.
		advanced: { disableOriginCheck: false },
		plugins: origins ? [probes, privateIssuerSignInPlugin(origins)] : [probes],
	});
}

/** POSTs to the stand-in /sign-in/sso with `callbackURL`. */
function signIn(auth: ReturnType<typeof instance>, callbackURL: string): Promise<Response> {
	return auth.handler(
		new Request(`${BASE}/api/auth/sign-in/sso`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: BASE },
			body: JSON.stringify({ callbackURL }),
		}),
	);
}

/** GETs `path` and returns the probe's answer. */
async function ask(
	auth: ReturnType<typeof instance>,
	path: string,
): Promise<{ idp: boolean; idpAsRedirect: boolean; unlisted: boolean; own: boolean }> {
	const response = await auth.handler(new Request(`${BASE}/api/auth${path}`));
	expect(response.status).toBe(200);
	return response.json();
}

describe("the private-issuer sign-in plugin, in a real better-auth instance", () => {
	const listed = new Set(["https://idp.corp.example"]);

	it.each(["/sso/callback/corp-oidc", "/sso/callback"])("extends the predicate for IdP endpoints on %s, never for redirects", async (path) => {
		const auth = instance(listed);
		expect(await ask(auth, path)).toEqual({ idp: true, idpAsRedirect: false, unlisted: false, own: true });
	});

	it("extends it on /sign-in/sso too, where the plugin checks the stored endpoints before redirecting", async () => {
		const response = await signIn(instance(listed), "/dashboard");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ idp: true });
	});

	it("still refuses a listed origin as /sign-in/sso's callbackURL — redirect trust is not widened", async () => {
		const response = await signIn(instance(listed), "https://idp.corp.example/after-sign-in");
		expect(response.status).toBe(403);
		// The control: the same check admits the console's own origin, so the 403 above is that check.
		// (Two things hold this: route middleware such as this check reads better-auth's own predicate,
		// and the extension never answers a question asked with settings — the callback cases above.)
		expect((await signIn(instance(listed), `${BASE}/dashboard`)).status).toBe(200);
	});

	it.each(["/sso/saml2/sp/acs/corp-saml", "/sign-in/social"])("leaves %s exactly as better-auth built it", async (path) => {
		const auth = instance(listed);
		expect(await ask(auth, path)).toEqual({ idp: false, idpAsRedirect: false, unlisted: false, own: true });
	});

	it("does not leak into the shared context: a later request elsewhere sees the plain predicate", async () => {
		const auth = instance(listed);
		await ask(auth, "/sso/callback/corp-oidc");
		expect(await ask(auth, "/sign-in/social")).toEqual({ idp: false, idpAsRedirect: false, unlisted: false, own: true });
		const context = await auth.$context;
		expect(context.isTrustedOrigin(IDP_URL)).toBe(false);
	});

	it("without the plugin, sign-in refuses the IdP — the behaviour it exists to change", async () => {
		expect(await ask(instance(), "/sso/callback/corp-oidc")).toEqual({ idp: false, idpAsRedirect: false, unlisted: false, own: true });
		expect(await (await signIn(instance(), "/dashboard")).json()).toEqual({ idp: false });
	});
});
