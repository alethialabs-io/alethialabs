// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal: the staff incident switch-off. Switches one feature off for one organization in an
// abuse or security incident, with staff's reason recorded, the operator log written and the owners
// emailed. Gate and authority: ../shared.ts. The rules are lib/entitlements/staff.ts.

import { NextResponse } from "next/server";
import { switchOffFeature, switchOffInput } from "@/lib/entitlements/staff";
import { fresh, ledgerStaffCaller } from "../shared";

export const dynamic = "force-dynamic";

/** Refusal reason → HTTP status. */
const REFUSAL_STATUS = {
	org_not_found: 404,
	already_off: 409,
	until_not_future: 400,
	until_required: 400,
	until_too_far: 400,
} as const;

/**
 * Body: `{ organizationId, featureKey, incident: "abuse" | "security", reason, ownerNotice, until? }`.
 * `featureKey` is a switch the ledger routes (a protected feature is refused). A `byoRunners`
 * switch-off needs `until`, at most 7 days ahead (renew with a new call once it ends). Answers 201
 * `{ grant, ownersEmailed, limits }` (0 owners means nobody was reached: tell them another way;
 * `limits` lists what the switch-off does NOT do), or 400 / 404 / 409 `{ error }`.
 */
export async function POST(req: Request): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await ledgerStaffCaller(req, body);
	if (caller.refused) return caller.refused;
	const parsed = switchOffInput.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "invalid request body" }, { status: 400 });
	}
	const result = await switchOffFeature(parsed.data, caller.email, new Date());
	if (!result.ok) return fresh({ error: result.reason }, REFUSAL_STATUS[result.reason]);
	return fresh({ grant: result.grant, ownersEmailed: result.ownersEmailed, limits: result.limits }, 201);
}
