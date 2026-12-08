// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SP-initiated SSO entry point: https://<origin>/sso/<org-slug>. The SSO settings page hands this
// URL to the customer's IdP admin (and users bookmark it), but it previously 404'd — nothing served
// it. Resolve the org by slug, pick its provider, and hand off to @better-auth/sso's sign-in.
//
// With several providers, `?provider=<providerId>` (or `?domain=`) selects one; otherwise the sole
// provider is used. Errors redirect to /login rather than leaking whether an org/provider exists.
//
// Resuming a connection (#8042). When the sign-in page was reached by the OAuth provider's signed-out
// authorize redirect (an MCP client connecting), the form passes the provider's signed query here as
// `?oauth_query=`. It goes into the sign-in body exactly as `oauthProviderClient()` would put it on a
// fetch: the provider's before-hook verifies the signature and its expiry and refuses the sign-in if
// either fails, and on an OIDC callback its after-hook continues the authorization. The sign-in's
// `callbackURL` is that authorize request too, for a SAML response, whose relay state does not carry
// the hook's context (lib/auth/oauth-resume.ts `oauthAuthorizeContinuation`).

import { and, eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { oauthAuthorizeContinuation } from "@/lib/auth/oauth-resume";
import { safeNext } from "@/lib/auth/safe-next";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { organization, ssoProvider } from "@/lib/db/schema";
import { redirectToPath } from "@/lib/http/redirect";

/** better-auth's sign-in/sso response carries the IdP redirect target. */
const signInResponse = z.object({ url: z.string().url() });

/** The OAuth provider's refusal of a signed query it cannot verify (bad signature or expired). */
const signatureRefusal = z.object({ error: z.literal("invalid_signature") });

/**
 * Fall back to the normal login page — never reveal whether the org/provider exists. A relative
 * redirect: behind the tunnel `req.nextUrl.origin` is the server's bind address (#8785).
 */
function toLogin(reason: string): NextResponse {
	return redirectToPath(`/login?${new URLSearchParams({ sso_error: reason })}`);
}

export async function GET(
	req: NextRequest,
	{ params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
	const { slug } = await params;
	const db = getServiceDb();

	const [org] = await db
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.slug, slug))
		.limit(1);
	if (!org) return toLogin("unknown_org");

	const wantedProvider = req.nextUrl.searchParams.get("provider");
	const wantedDomain = req.nextUrl.searchParams.get("domain");

	const providers = await db
		.select({
			providerId: ssoProvider.providerId,
			domain: ssoProvider.domain,
		})
		.from(ssoProvider)
		.where(
			wantedProvider
				? and(
						eq(ssoProvider.organizationId, org.id),
						eq(ssoProvider.providerId, wantedProvider),
					)
				: eq(ssoProvider.organizationId, org.id),
		);

	const chosen = wantedDomain
		? providers.find((p) => p.domain === wantedDomain)
		: providers[0];
	if (!chosen) return toLogin("no_provider");

	// The provider's signed query, when the sign-in is resuming a connection. Verified by the server.
	const oauthQuery = req.nextUrl.searchParams.get("oauth_query") || null;
	// The sign-in form passes its own `next` through; only a same-origin path is carried on.
	const callbackURL = oauthQuery
		? oauthAuthorizeContinuation(oauthQuery)
		: (safeNext(req.nextUrl.searchParams.get("next")) ?? "/dashboard");

	// Dispatch through auth.handler: the sso() plugin is loaded via the ee/ seam, so `auth.api`
	// can't statically type its endpoints and the open-core guard forbids importing @alethia/ee.
	try {
		const forwardedHeaders = new Headers(req.headers);
		forwardedHeaders.set("content-type", "application/json");
		const res = await auth.handler(
			// On the configured auth origin, not `req.nextUrl.origin` (the bind address behind the tunnel).
			// better-auth builds the IdP's redirect URI from its own baseURL either way; this keeps the
			// internal request from claiming an address nobody serves (#8785).
			new Request(new URL("/api/auth/sign-in/sso", getAuthConfig().baseURL), {
				method: "POST",
				headers: forwardedHeaders,
				body: JSON.stringify({
					providerId: chosen.providerId,
					callbackURL,
					...(oauthQuery ? { oauth_query: oauthQuery } : {}),
				}),
			}),
		);
		const body: unknown = await res.json().catch(() => null);
		if (!res.ok) {
			// A refused signature (past its expiry, or altered) is not an SSO outage: the connection
			// has to be started again from the client.
			const refusedSignature = oauthQuery !== null && signatureRefusal.safeParse(body).success;
			return toLogin(refusedSignature ? "connection_expired" : "sso_unavailable");
		}
		const parsed = signInResponse.safeParse(body);
		if (!parsed.success) return toLogin("sign_in_unavailable");
		// The sign-in's own cookies go to the browser with the redirect. An OIDC sign-in sets the state
		// cookie the callback checks against the state it gets back (better-auth's state-cookie check);
		// dropped here, every OIDC sign-in through this URL came back "State not persisted correctly"
		// (found by the OIDC e2e, #9008). SAML carries its own relay state, which is why it worked.
		const redirect = NextResponse.redirect(parsed.data.url);
		for (const cookie of res.headers.getSetCookie()) redirect.headers.append("set-cookie", cookie);
		return redirect;
	} catch {
		// e.g. the provider's domain isn't verified yet — the plugin rejects sign-in.
		return toLogin("sso_unavailable");
	}
}
