// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Starting SSO from the step-up screen: `GET /step-up/sso/start?org=&provider=&next=` (EDN-E5-UI,
// #8650). It differs from the public `/sso/[slug]` entry in the three ways a step-up needs:
//
//   1. Only a VERIFIED provider of the organization is started, and only for a signed-in ACTIVE
//      member of it (`readStepUpSso`, which reads the session's person, never `currentActor()`, whose
//      gate is what sent them here). `/sso/[slug]` takes any provider, verified or not.
//   2. Every failure comes back to the step-up screen (`?error=`), with `org` and `next` kept, never
//      to /login: the person is signed in, and the sign-in page would only send them back here.
//      The IdP's own failure text is never shown; the provider's failed callback is routed there too
//      (`errorCallbackURL`).
//   3. Success returns to `next` (through `safeNext`), or to the organization.
//
// The sign-in itself is better-auth's SSO plugin, dispatched through `auth.handler` as `/sso/[slug]`
// does (the plugin is loaded through the ee/ seam, so `auth.api` cannot type its endpoints).

import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { safeNext } from "@/lib/auth/safe-next";
import { getAuthConfig } from "@/lib/config/auth";
import { redirectToPath } from "@/lib/http/redirect";
import { orgHref, PERSONAL_ORG_SLUG } from "@/lib/routing";
import { readStepUpSso, stepUpScreen } from "../step-up-sso-read";

/** better-auth's sign-in/sso response carries the IdP redirect target. */
const signInResponse = z.object({ url: z.string().url() });

/** Starts SSO through one of the organization's verified providers, or returns to the screen. */
export async function GET(req: NextRequest): Promise<NextResponse> {
	const params = req.nextUrl.searchParams;
	const org = params.get("org") ?? "";
	const wanted = params.get("provider");
	const next = safeNext(params.get("next"));

	const session = await auth.api.getSession({ headers: req.headers }).catch(() => null);
	if (!session?.user) {
		return redirectToPath(`/login?${new URLSearchParams({ next: stepUpScreen(org, next) }).toString()}`);
	}
	const context = await readStepUpSso(session.user.id, session.user.email, org);
	// Not a member of it, or no such organization: nothing about it is said.
	if (!context) return redirectToPath(orgHref(PERSONAL_ORG_SLUG));

	const chosen = wanted ? context.providers.find((p) => p.providerId === wanted) : context.providers[0];
	/** Back to the screen with the failure, naming the provider it went through when there is one. */
	const failed = (reason: string) =>
		redirectToPath(stepUpScreen(context.org.id, next, { error: reason, ...(chosen ? { provider: chosen.providerId } : {}) }));
	if (!chosen) return failed("no_provider");

	try {
		const headers = new Headers(req.headers);
		headers.set("content-type", "application/json");
		const res = await auth.handler(
			// On the configured auth origin, as /sso/[slug] does (#8785): never the bind address.
			new Request(new URL("/api/auth/sign-in/sso", getAuthConfig().baseURL), {
				method: "POST",
				headers,
				body: JSON.stringify({
					providerId: chosen.providerId,
					callbackURL: next ?? orgHref(context.org.slug),
					// A failed callback (the IdP refused, or the response did not verify) lands back here.
					errorCallbackURL: stepUpScreen(context.org.id, next, { provider: chosen.providerId }),
				}),
			}),
		);
		if (!res.ok) return failed("sso_unavailable");
		const parsed = signInResponse.safeParse(await res.json().catch(() => null));
		if (!parsed.success) return failed("sso_unavailable");
		return NextResponse.redirect(parsed.data.url);
	} catch {
		return failed("sso_unavailable");
	}
}
