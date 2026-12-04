// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A redirect to one of this console's own pages, written as a RELATIVE `Location` (#8785).
//
// Why not `NextResponse.redirect(new URL(path, req.url))`: behind the Cloudflare Tunnel the
// standalone Next server answers on its bind address, so `req.url` and `req.nextUrl.origin` are
// `http://0.0.0.0:3000`, not the address the browser used. A redirect built on them sends the person
// to an unreachable host — on production `/sso/<slug>` and `/approvals/<id>` both did. A relative
// `Location` (RFC 9110 §10.2.2) is resolved by the browser against the URL it actually requested,
// so it is right behind any proxy, on any instance, with or without `NEXT_PUBLIC_APP_URL` set.
//
// `proxy.ts` is not affected: middleware sees the forwarded Host, so its `nextUrl.clone()` redirects
// already carry the public origin.

import { NextResponse } from "next/server";

/** The redirect statuses a same-console page redirect uses. */
export type SameOriginRedirectStatus = 303 | 307;

/**
 * Redirects to `location`, a path on this console (`/login?x=1`). Refuses anything that is not a
 * same-origin path, so it cannot be turned into an open redirect by a caller that passes input.
 */
export function redirectToPath(location: string, status: SameOriginRedirectStatus = 307): NextResponse {
	if (!location.startsWith("/") || location.startsWith("//") || location.startsWith("/\\")) {
		throw new Error(`redirectToPath takes a same-origin path, got ${JSON.stringify(location)}`);
	}
	return new NextResponse(null, { status, headers: { Location: location } });
}
