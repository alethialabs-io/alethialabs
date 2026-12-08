// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SIGN-IN THROUGH AN OIDC ISSUER ON A PRIVATE NETWORK (#9008). Registration is half of it: discovery
// (./oidc-discovery.ts) accepts a listed private origin through the outbound guard. The other half is
// sign-in, where @better-auth/sso checks the stored token, userinfo and JWKS endpoints itself — when
// sign-in starts (`ensureRuntimeDiscovery` → `assertServerFetchedOIDCEndpointsAllowed`) and again before
// each fetch in the callback (`fetchOIDCEndpoint`, `validateOIDCIdToken`). It refuses a host that is not
// publicly routable unless `ctx.context.isTrustedOrigin` accepts the URL — and that predicate reads
// better-auth's `trustedOrigins`, which by the 2026-12-01 ruling is never widened.
//
// So this plugin extends the PREDICATE, not the list, and only where it must:
//   · on the three OIDC sign-in routes (`/sign-in/sso`, `/sso/callback/:providerId`, and `/sso/callback`
//     for a shared redirect URI) and no other;
//   · for IdP-ENDPOINT questions only. Every redirect-trust question better-auth and the SSO plugin ask
//     passes the predicate a second argument (`{ allowRelativePaths }`: the origin-check middleware that
//     judges a sign-in's callbackURL/errorCallbackURL/newUserCallbackURL, and the plugin's safe-redirect
//     helper); every IdP-endpoint question passes the URL alone. The extension answers only a call with
//     no second argument, so a listed origin never becomes a trusted REDIRECT target, even on these routes.
//     ./private-issuer-plugin.test.ts drives the real origin-check middleware to hold that;
//   · for that one request: the override is returned as the before-hook's context, which better-auth
//     merges into that request's own copy of the auth context, never the shared one;
//   · for exactly the listed origins (./private-issuers.ts), matched by exact https origin.
//
// The origin header itself is checked against the list, not the predicate (better-auth's
// `validateOrigin`), so it is untouched. The SAML endpoints are different routes and are not matched.
//
// Mounted by lib/auth/plugins.ts only when the enterprise build mounts the SSO plugin and the allowlist
// is on; with the allowlist off (the default, and always on hosted) it is not mounted at all.

import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { isPrivateIssuerUrl } from "@/lib/sso/private-issuers";

/** The @better-auth/sso routes that start or complete an OIDC sign-in, as better-auth names them in `ctx.path`. */
export const OIDC_SIGN_IN_PATHS: readonly string[] = ["/sign-in/sso", "/sso/callback/:providerId", "/sso/callback"];

/** The trust predicate better-auth puts on the auth context. */
type TrustPredicate = (url: string, settings?: { allowRelativePaths: boolean }) => boolean;

/**
 * The predicate extended with the listed origins: `base`'s answer, or — for an IdP-endpoint question,
 * asked with the URL alone — an absolute https URL whose exact origin is listed. A redirect-trust
 * question (asked with `settings`) gets `base`'s answer and nothing more.
 *
 * @param base better-auth's own predicate, bound to its context
 * @param origins the operator's allowlist
 */
export function extendTrust(base: TrustPredicate, origins: ReadonlySet<string>): TrustPredicate {
	return (url, settings) => base(url, settings) || (settings === undefined && isPrivateIssuerUrl(url, origins));
}

/**
 * The better-auth plugin that lets OIDC sign-in reach a listed private issuer's endpoints.
 *
 * @param origins the operator's allowlist; the caller mounts this only when it is non-empty
 */
export function privateIssuerSignInPlugin(origins: ReadonlySet<string>) {
	return {
		id: "sso-private-issuers",
		hooks: {
			before: [
				{
					matcher: (ctx: { path?: string }) => origins.size > 0 && OIDC_SIGN_IN_PATHS.includes(ctx.path ?? ""),
					handler: createAuthMiddleware(async (ctx) => {
						const base = ctx.context;
						const isTrustedOrigin = extendTrust(base.isTrustedOrigin.bind(base), origins);
						return { context: { context: { isTrustedOrigin } } };
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
}
