// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8081): revoke an activation's link, as the verified staff member. Gate and
// authority: ../../../shared.ts.

import { NextResponse } from "next/server";
import { revokeActivation } from "@/lib/enterprise-plan/activations";
import { enterpriseStaffCaller, fresh } from "../../../shared";
import { ACT_REFUSAL_STATUS, activationIdParam } from "../shared";

export const dynamic = "force-dynamic";

/** Withdraws an activation whose link has not been used. Answers `{ activation }`, or `{ error }`. */
export async function POST(req: Request, { params }: { params: Promise<{ activationId: string }> }): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => ({}));
	const caller = await enterpriseStaffCaller(req, body, "mutate");
	if (caller.refused) return caller.refused;
	const id = activationIdParam.safeParse((await params).activationId);
	if (!id.success) return NextResponse.json({ error: "Not an activation id." }, { status: 400 });
	const result = await revokeActivation(caller.email, id.data);
	if (!result.ok) return fresh({ error: result.reason }, ACT_REFUSAL_STATUS[result.reason]);
	return fresh({ activation: result.activation });
}
