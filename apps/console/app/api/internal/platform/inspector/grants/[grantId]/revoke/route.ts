// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Revoke an inspector grant before its expiry (#9136), for platform admins only
// (lib/inspector/guard.ts `inspectorAdmin`). The revocation and its operator-log row are written in one
// transaction; a grant is revoked once (409 the second time). From the revocation on, every read the
// inspector makes is refused.

import { z } from "zod";
import { grantView, revokeGrant } from "@/lib/inspector/grants";
import { inspectorAdmin } from "@/lib/inspector/guard";
import { badQuery, noStore } from "@/lib/inspector/serve";

export const dynamic = "force-dynamic";

const grantIdParam = z.object({ grantId: z.uuid("grantId is a grant id") });

/** Ends the grant now. */
export async function POST(req: Request, { params }: { params: Promise<{ grantId: string }> }): Promise<Response> {
	const body: unknown = await req.json().catch(() => undefined);
	const caller = await inspectorAdmin(req, body);
	if (caller.refused) return caller.refused;
	const parsed = grantIdParam.safeParse(await params);
	if (!parsed.success) return badQuery(parsed.error);
	const now = new Date();
	const result = await revokeGrant(parsed.data.grantId, caller.email, now);
	if (!result.ok) {
		return noStore({ error: result.reason }, result.reason === "not_found" ? 404 : 409);
	}
	return noStore({ grant: grantView(result.grant, now) });
}
