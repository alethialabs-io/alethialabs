// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8079): the Enterprise requests queue. GET lists the leads the contact-sales form
// created, newest first, keyset-paged. Gate and authority: ../shared.ts. The logic is
// lib/enterprise-plan/leads.ts.

import type { NextResponse } from "next/server";
import { listLeads, listLeadsInput } from "@/lib/enterprise-plan/leads";
import { badRequest, enterpriseStaffCaller, fresh } from "../shared";

export const dynamic = "force-dynamic";

/**
 * Lists leads. Query: `status` (new, pilot, contract_sent, closed), `owner` (a staff email, or
 * `unassigned`), `cursor` (the `nextCursor` of the previous page), `limit` (1–100, default 50).
 * Answers `{ leads, nextCursor }`.
 */
export async function GET(req: Request): Promise<NextResponse> {
	const caller = await enterpriseStaffCaller(req, undefined, "read");
	if (caller.refused) return caller.refused;
	const url = new URL(req.url);
	const limit = url.searchParams.get("limit");
	const parsed = listLeadsInput.safeParse({
		status: url.searchParams.get("status") ?? undefined,
		owner: url.searchParams.get("owner") ?? undefined,
		cursor: url.searchParams.get("cursor") ?? undefined,
		limit: limit === null ? undefined : Number(limit),
	});
	if (!parsed.success) return badRequest(parsed.error.issues, "invalid query");
	return fresh(await listLeads(parsed.data));
}
