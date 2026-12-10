// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inspector grants (#9136; Наредба Н-18, чл. 52с, ал. 3), for platform admins only
// (lib/inspector/guard.ts `inspectorAdmin`).
//
//   GET   every grant, newest first, each with its state now (active / expired / revoked)
//   POST  record a grant: { email, personName, authority, authorityReference, expiresAt } — every
//         field required, the expiry in the future and at most 90 days away (lib/inspector/grants.ts).
//         The grant and its operator-log row are written in one transaction.

import { createGrant, grantInputSchema, grantView, listGrants } from "@/lib/inspector/grants";
import { inspectorAdmin } from "@/lib/inspector/guard";
import { badQuery, noStore } from "@/lib/inspector/serve";

export const dynamic = "force-dynamic";

/** Every grant, newest first. */
export async function GET(req: Request): Promise<Response> {
	const caller = await inspectorAdmin(req);
	if (caller.refused) return caller.refused;
	const now = new Date();
	const grants = await listGrants();
	return noStore({ grants: grants.map((g) => grantView(g, now)) });
}

/** Records a grant. */
export async function POST(req: Request): Promise<Response> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await inspectorAdmin(req, body);
	if (caller.refused) return caller.refused;
	const now = new Date();
	const parsed = grantInputSchema(now).safeParse(body);
	if (!parsed.success) return badQuery(parsed.error);
	const grant = await createGrant(parsed.data, caller.email, now);
	return noStore({ grant: grantView(grant, now) }, 201);
}
