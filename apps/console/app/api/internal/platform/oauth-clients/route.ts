// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8782): the MCP authorization server's registered OAuth clients, for staff.
// GET lists them, newest first, keyset-paged. Gate and authority: ./shared.ts. The logic is
// lib/agents/oauth-clients.ts. Revoking one is ./revoke/route.ts.

import { NextResponse } from "next/server";
import { listOAuthClients, listOAuthClientsInput } from "@/lib/agents/oauth-clients";
import { fresh, oauthClientStaffCaller } from "./shared";

export const dynamic = "force-dynamic";

/**
 * Lists registered clients. Query: `registration` (`cimd` or `dynamic`), `cursor` (the previous
 * page's `nextCursor`), `limit` (1–100, default 50). Answers `{ clients, nextCursor }`, or 400 `{ error }`.
 */
export async function GET(req: Request): Promise<NextResponse> {
	const caller = await oauthClientStaffCaller(req);
	if (caller.refused) return caller.refused;
	const url = new URL(req.url);
	const limit = url.searchParams.get("limit");
	const parsed = listOAuthClientsInput.safeParse({
		registration: url.searchParams.get("registration") ?? undefined,
		cursor: url.searchParams.get("cursor") ?? undefined,
		limit: limit === null ? undefined : Number(limit),
	});
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "invalid query" }, { status: 400 });
	}
	return fresh(await listOAuthClients(parsed.data));
}
