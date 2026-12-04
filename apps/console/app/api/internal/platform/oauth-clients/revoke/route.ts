// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8782): revoke a registered OAuth client. Gate and authority: ../shared.ts.
// What revoking does is lib/agents/oauth-clients.ts. The client id travels in the body, not the
// path, because a CIMD client's id is its metadata document's URL.

import { NextResponse } from "next/server";
import { revokeOAuthClient, revokeOAuthClientInput } from "@/lib/agents/oauth-clients";
import { log } from "@/lib/observability/log";
import { fresh, oauthClientStaffCaller } from "../shared";

export const dynamic = "force-dynamic";

/**
 * Revokes the client. Body: `{ clientId }`. Answers `{ revoked }` with what was done (all zero
 * counts and `disabledNow: false` for a client already revoked), 404 `{ error: "not_found" }`, or 400.
 */
export async function POST(req: Request): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await oauthClientStaffCaller(req, body);
	if (caller.refused) return caller.refused;
	const parsed = revokeOAuthClientInput.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "invalid request body" }, { status: 400 });
	}
	const result = await revokeOAuthClient(parsed.data.clientId);
	if (!result.ok) return fresh({ error: result.reason }, 404);
	log.info("[oauth-clients] staff revoked an OAuth client", {
		client_id: result.clientId,
		disabled_now: result.disabledNow,
		grants_revoked: result.grantsRevoked,
		access_tokens_deleted: result.accessTokensDeleted,
		refresh_tokens_deleted: result.refreshTokensDeleted,
		consents_emptied: result.consentsEmptied,
	});
	return fresh({ revoked: result });
}
