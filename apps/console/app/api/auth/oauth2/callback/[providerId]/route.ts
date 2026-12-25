// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The registered callback of the generic OAuth providers (GitLab, Bitbucket):
// `/api/auth/oauth2/callback/<id>`. Better Auth 1.7 serves them from `/callback/:id`, so a request
// that arrives here is handed to Better Auth in-process at `/api/auth/callback/<id>`, with its query
// string, cookies and headers as they came. The authorize request and the token exchange both name
// this address as `redirect_uri` (lib/auth/generic-oauth-callback.ts explains why), so nothing the
// provider compares changes. Without this route the request falls to the catch-all and 404s.
//
// The handling is the catch-all's for a callback: the trusted client-IP check, then Better Auth.

import { auth } from "@/lib/auth";
import { toCoreCallbackRequest } from "@/lib/auth/generic-oauth-callback";
import { trustedIpFailure } from "@/lib/auth/trusted-ip";

/** Hands a registered generic callback to Better Auth's core callback; 404 for an unknown provider. */
async function forward(request: Request): Promise<Response> {
	const core = await toCoreCallbackRequest(request);
	if (!core) return Response.json({ error: "not_found" }, { status: 404 });
	return trustedIpFailure(core) ?? auth.handler(core);
}

/** The provider's redirect back with `code` and `state` in the query string. */
export function GET(request: Request): Promise<Response> {
	return forward(request);
}

/** A `response_mode=form_post` redirect back; Better Auth re-issues it as a GET to its callback. */
export function POST(request: Request): Promise<Response> {
	return forward(request);
}
