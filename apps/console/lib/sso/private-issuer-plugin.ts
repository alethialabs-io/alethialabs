// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SIGN-IN THROUGH AN OIDC ISSUER ON A PRIVATE NETWORK (#9008). Registration is half of it: discovery
// (./oidc-discovery.ts) accepts a listed private origin through the outbound guard. The other half is
// the sign-in callback, where @better-auth/sso fetches the token, userinfo and JWKS endpoints itself
// (`fetchOIDCEndpoint`, `validateOIDCIdToken`). Before each fetch the plugin refuses a host that is not
// publicly routable unless `ctx.context.isTrustedOrigin` accepts the URL — and that predicate reads
// better-auth's `trustedOrigins`, which by the 2026-12-01 ruling is never widened.
//
// So this plugin extends the PREDICATE, not the list, and only where it must:
//   · on the two OIDC callback routes (`/sso/callback/:providerId`, and `/sso/callback` for a shared
//     redirect URI) and no other route — sign-in start, the SAML endpoints, every redirect check on
//     every other route keep the predicate exactly as better-auth built it;
//   · for that one request: the override is returned as the before-hook's context, which better-auth
//     merges into that request's own copy of the auth context, never the shared one;
//   · for exactly the listed origins (./private-issuers.ts), matched by exact https origin.
//
// What else reads the predicate on those routes was checked against @better-auth/sso 1.7.x: the OIDC
// callback's redirects go to the callback and error URLs stored in the sign-in state, which were checked
// against the UNEXTENDED predicate when sign-in started, so no caller-supplied redirect target is ever
// judged by the extended one. The SAML assertion consumer, which does judge a RelayState, is a
// different route and is not matched here.
//
// Mounted by lib/auth/plugins.ts only when the enterprise build mounts the SSO plugin and the allowlist
// is on; with the allowlist off (the default, and always on hosted) it is not mounted at all.

import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { isPrivateIssuerUrl } from "@/lib/sso/private-issuers";

/** The @better-auth/sso routes that complete an OIDC sign-in, as better-auth names them in `ctx.path`. */
export const OIDC_CALLBACK_PATHS: readonly string[] = ["/sso/callback/:providerId", "/sso/callback"];

/** The trust predicate better-auth puts on the auth context. */
type TrustPredicate = (url: string, settings?: { allowRelativePaths: boolean }) => boolean;

/**
 * The predicate extended with the listed origins: `base`'s answer, or an absolute https URL whose exact
 * origin is listed.
 *
 * @param base better-auth's own predicate, bound to its context
 * @param origins the operator's allowlist
 */
export function extendTrust(base: TrustPredicate, origins: ReadonlySet<string>): TrustPredicate {
	return (url, settings) => base(url, settings) || isPrivateIssuerUrl(url, origins);
}

/**
 * The better-auth plugin that lets the OIDC callback fetch a listed private issuer's endpoints.
 *
 * @param origins the operator's allowlist; the caller mounts this only when it is non-empty
 */
export function privateIssuerSignInPlugin(origins: ReadonlySet<string>) {
	return {
		id: "sso-private-issuers",
		hooks: {
			before: [
				{
					matcher: (ctx: { path?: string }) => origins.size > 0 && OIDC_CALLBACK_PATHS.includes(ctx.path ?? ""),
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
