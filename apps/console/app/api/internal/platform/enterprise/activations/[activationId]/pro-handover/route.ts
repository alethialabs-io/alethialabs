// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8227): retry the Pro handover of a contract in the "Pro still active" queue — ask
// the billing provider again to end the org's Pro subscription now, and start the contract if it does.
// Admin only. Gate and authority: ../../../shared.ts. The logic is lib/enterprise-plan/pro-handover.ts.

import { NextResponse } from "next/server";
import { retryProHandover } from "@/lib/enterprise-plan/activations";
import { enterpriseStaffCaller, fresh } from "../../../shared";
import { activationIdParam } from "../shared";

export const dynamic = "force-dynamic";

/**
 * Retries the handover. Answers `{ outcome: "ended" | "failed", activation }` — a provider that still
 * refuses is a 200 with `failed` and the error on `activation.proHandover.lastError` — or `{ error }`.
 */
export async function POST(req: Request, { params }: { params: Promise<{ activationId: string }> }): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => ({}));
	const caller = await enterpriseStaffCaller(req, body, "mutate");
	if (caller.refused) return caller.refused;
	const id = activationIdParam.safeParse((await params).activationId);
	if (!id.success) return NextResponse.json({ error: "Not an activation id." }, { status: 400 });
	const result = await retryProHandover(caller.email, id.data);
	if (!result.ok) return fresh({ error: result.reason }, result.reason === "not_found" ? 404 : 409);
	return fresh({ outcome: result.outcome, activation: result.activation });
}
