// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getSessionCookie } from "better-auth/cookies";
import { type NextRequest, NextResponse } from "next/server";
import { ORG_PATH_HEADER, orgPathToPublish } from "@/lib/authz/org-path";
import { START_PRO_INTENT_COOKIE, startProIntentTarget } from "@/lib/billing/start-pro-intent";
import {
	CLI_MIN_VERSION_HEADER,
	CLI_REQUEST_ID_HEADER,
	checkCliHandshake,
	cliTooOldResponse,
	configuredMinimumCliVersion,
	formatCliVersion,
	isCliApiPath,
	newCliRequestId,
} from "@/lib/cli/version";
import { isUnofferedPreviewPath } from "@/components/settings/preview/previews-offered";
import { isDeadPath } from "@/lib/dead-paths";

// Routes that require a session. The post-signup onboarding flow (/onboarding) is
// gated too so unauthenticated hits bounce to /login instead of erroring server-side, and so is
// the card payment's 3-D Secure return (/checkout/return).
const PRIVATE_ROUTES = ["/dashboard", "/cli", "/onboarding", "/checkout"];

// Public auth UI pages — never bounce these (avoids redirect loops on a stale cookie).
const AUTH_ROUTES = ["/login", "/signup", "/auth"];

/** The route Next builds from `app/not-found.tsx`. It renders with status 404. */
const NOT_FOUND_ROUTE = "/_not-found";

/**
 * Optimistic route guard: checks for the Better Auth session cookie (no DB hit)
 * and redirects accordingly. Full session validation happens server-side in the
 * route/layout via auth.api.getSession — this only gates navigation.
 */
export async function proxy(request: NextRequest) {
	const path = request.nextUrl.pathname;

	// An address nothing is ever served at. First, so the answer is the same with or without a session.
	if (isDeadPath(path)) return notFoundResponse(request);
	// A page the console does not offer yet: the generic not-found too, not the project's.
	if (isUnofferedPreviewPath(path)) return notFoundResponse(request);

	// Back-compat: the sign-in page moved from /auth/signin to /login. Redirect old
	// bookmarks / external links, preserving any query (e.g. ?next, MCP authorize).
	if (path === "/auth/signin") {
		const url = request.nextUrl.clone();
		url.pathname = "/login";
		return NextResponse.redirect(url);
	}

	const isAuthRoute = AUTH_ROUTES.some((r) => path.startsWith(r));
	const isPrivateRoute = PRIVATE_ROUTES.some((r) => path.startsWith(r));

	const hasSession = Boolean(getSessionCookie(request));

	if (!hasSession && !isAuthRoute && isPrivateRoute) {
		const url = request.nextUrl.clone();
		url.pathname = "/login";
		// Preserve the original path + query (e.g. ?device_code) for post-login redirect.
		const next = `${request.nextUrl.pathname}${request.nextUrl.search}`;
		if (next !== "/") url.searchParams.set("next", next);
		return NextResponse.redirect(url);
	}

	// A choice of Pro made on an onboarding page from before the plan question moved: the new
	// organization's first page becomes the "Start Pro" modal once, and the note is cleared in the same
	// response (lib/billing/start-pro-intent.ts). A prefetch is left alone, so it cannot spend the note.
	if (hasSession && !isPrefetch(request)) {
		const target = startProIntentTarget(path, request.cookies.get(START_PRO_INTENT_COOKIE)?.value);
		if (target) {
			const response = NextResponse.redirect(new URL(target, request.nextUrl));
			response.cookies.delete(START_PRO_INTENT_COOKIE);
			return response;
		}
	}

	// NOTE: we deliberately do NOT bounce `hasSession && isAuthRoute` here. This cookie
	// check is optimistic (presence only, no DB hit), so a stale/expired cookie would
	// otherwise trap the user — /login → /dashboard → the server throws Unauthorized →
	// 500, with no way back to the sign-in form. The "already logged in → dashboard"
	// redirect lives in the /login page instead, gated on a *validated* session
	// (getOwner()).

	// Publish the request path so server code can see the address it is answering (#4133).
	//
	// There is no supported way to read the pathname from a server action or an RSC — `next/headers`
	// gives request headers and nothing about the route — and `currentActor()` needs it to take the
	// tenant from the URL rather than from `session.active_organization_id`. See
	// `lib/authz/org-scope.ts` for why the URL wins.
	//
	// `set` REPLACES any inbound value, which is the whole anti-forgery story: a client that sends
	// its own `x-alethia-path` has it overwritten on every path this matcher covers, and the matcher
	// covers everything but static assets.
	//
	// The one exception is a server action Next forwards to another worker. That request's URL is
	// the worker's route pattern (`/[org]`), not an address, so the path published on the first pass
	// is kept (#5001). `orgPathToPublish` states the conditions and what forging them would get.
	const forwarded = new Headers(request.headers);
	forwarded.set(ORG_PATH_HEADER, orgPathToPublish(path, request.headers));

	if (isCliApiPath(path)) return cliHandshake(request, forwarded);

	return NextResponse.next({ request: { headers: forwarded } });
}

/**
 * The app's not-found page at the requested address, with status 404 and `noindex`. The path is
 * published as on every other request that renders app code, so an `x-alethia-path` the client sent
 * never reaches a reader.
 */
function notFoundResponse(request: NextRequest): NextResponse {
	const url = request.nextUrl.clone();
	url.pathname = NOT_FOUND_ROUTE;
	url.search = "";
	const forwarded = new Headers(request.headers);
	forwarded.set(ORG_PATH_HEADER, request.nextUrl.pathname);
	return NextResponse.rewrite(url, {
		status: 404,
		headers: { "x-robots-tag": "noindex" },
		request: { headers: forwarded },
	});
}

/** Whether the request is a router prefetch, which must not act on one-time state. */
function isPrefetch(request: NextRequest): boolean {
	return request.headers.has("next-router-prefetch") || request.headers.get("purpose") === "prefetch";
}

/**
 * The CLI API's half of the version handshake (`lib/cli/version.ts`). Every `/api/cli` response —
 * the route's own answer, a 426 refusal, a route's error — carries a freshly minted `X-Request-Id`,
 * and the route handler sees the same id on its request, replacing any the client sent. When the
 * operator configured a minimum it is named in `X-Alethia-Min-CLI` on every answer, and a CLI that
 * declares a version below it is refused here, before any route code runs. A request that names no
 * version, or one that does not parse, passes: the refusal needs evidence of an old CLI.
 */
function cliHandshake(request: NextRequest, forwarded: Headers): NextResponse {
	const requestId = newCliRequestId();
	const handshake = checkCliHandshake(request.headers, configuredMinimumCliVersion());
	if (!handshake.ok) {
		const refused = cliTooOldResponse(handshake, requestId);
		refused.headers.set(CLI_REQUEST_ID_HEADER, requestId);
		return refused;
	}

	forwarded.set(CLI_REQUEST_ID_HEADER, requestId);
	const response = NextResponse.next({ request: { headers: forwarded } });
	response.headers.set(CLI_REQUEST_ID_HEADER, requestId);
	if (handshake.minimum) {
		response.headers.set(CLI_MIN_VERSION_HEADER, formatCliVersion(handshake.minimum));
	}
	return response;
}

export const config = {
	matcher: [
		// All paths except static assets, image optimizer, favicon, docs, media.
		//
		// `docs` is the exact first SEGMENT (`docs/…` or `docs` alone), not a prefix (#6113, ADR
		// 0005 stress test R13): as a prefix it also skipped `/docsy/…` and `/docs-team/…` — valid
		// org slugs — so those requests got no `x-alethia-path`, fell back to the session's org,
		// and kept whatever `x-alethia-path` the client sent.
		"/((?!_next/static|_next/image|favicon.ico|docs/|docs$|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
	],
};
