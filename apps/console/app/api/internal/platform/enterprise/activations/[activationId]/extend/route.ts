// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8081): extend a running pilot, as the verified staff member. Gate and authority:
// ../../../shared.ts.

import { NextResponse } from "next/server";
import { extendPilot, extendPilotInput } from "@/lib/enterprise-plan/activations";
import { badRequest, enterpriseStaffCaller, fresh } from "../../../shared";
import { ACT_REFUSAL_STATUS, activationIdParam } from "../shared";

export const dynamic = "force-dynamic";

/** Extends the pilot. Body: `{ days: 1–30 }`. Answers `{ activation }`, or `{ error }`. */
export async function POST(req: Request, { params }: { params: Promise<{ activationId: string }> }): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await enterpriseStaffCaller(req, body, "mutate");
	if (caller.refused) return caller.refused;
	const id = activationIdParam.safeParse((await params).activationId);
	if (!id.success) return NextResponse.json({ error: "Not an activation id." }, { status: 400 });
	const parsed = extendPilotInput.safeParse(body);
	if (!parsed.success) return badRequest(parsed.error.issues, "invalid request body");
	const result = await extendPilot(caller.email, id.data, parsed.data.days);
	if (!result.ok) return fresh({ error: result.reason }, ACT_REFUSAL_STATUS[result.reason]);
	return fresh({ activation: result.activation });
}
