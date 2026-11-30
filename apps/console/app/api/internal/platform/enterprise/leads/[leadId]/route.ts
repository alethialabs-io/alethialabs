// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8079): one Enterprise request. GET reads it; PATCH sets its owner and/or status,
// as the verified staff member. Gate and authority: ../../shared.ts.

import { NextResponse } from "next/server";
import { z } from "zod";
import { readLead, updateLead, updateLeadInput } from "@/lib/enterprise-plan/leads";
import { badRequest, enterpriseStaffCaller, fresh } from "../../shared";

export const dynamic = "force-dynamic";

/** The route's path parameter. */
const leadIdParam = z.uuid();

/** Reads one lead. Answers `{ lead }`, or 404. */
export async function GET(req: Request, { params }: { params: Promise<{ leadId: string }> }): Promise<NextResponse> {
	const caller = await enterpriseStaffCaller(req, undefined, "read");
	if (caller.refused) return caller.refused;
	const id = leadIdParam.safeParse((await params).leadId);
	if (!id.success) return NextResponse.json({ error: "Not a lead id." }, { status: 400 });
	const lead = await readLead(id.data);
	if (!lead) return fresh({ error: "not_found" }, 404);
	return fresh({ lead });
}

/**
 * Sets the owner and/or status. Body: `{ ownerEmail?: string | null, status?: "new" | "pilot" |
 * "contract_sent" | "closed" }`. Answers `{ lead }`, or 404.
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ leadId: string }> }): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await enterpriseStaffCaller(req, body, "mutate");
	if (caller.refused) return caller.refused;
	const id = leadIdParam.safeParse((await params).leadId);
	if (!id.success) return NextResponse.json({ error: "Not a lead id." }, { status: 400 });
	const parsed = updateLeadInput.safeParse(body);
	if (!parsed.success) return badRequest(parsed.error.issues, "invalid request body");
	const result = await updateLead(caller.email, id.data, parsed.data);
	if (!result.ok) return fresh({ error: result.reason }, 404);
	return fresh({ lead: result.lead });
}
