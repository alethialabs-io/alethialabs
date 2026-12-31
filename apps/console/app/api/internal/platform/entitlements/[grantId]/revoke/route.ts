// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal: end a STAFF entitlements-ledger grant early (a switch-off included, which brings
// the feature back). A contract or experiment grant is refused (409 `not_staff_grant`). Gate and authority: ../../shared.ts. The rules are lib/entitlements/staff.ts.

import { NextResponse } from "next/server";
import { revokeGrantInput, revokeLedgerGrant } from "@/lib/entitlements/staff";
import { fresh, ledgerStaffCaller } from "../../shared";

export const dynamic = "force-dynamic";

/** Refusal reason → HTTP status. */
const REFUSAL_STATUS = { not_found: 404, already_revoked: 409, notice_required: 400, not_staff_grant: 409 } as const;

/**
 * Body: `{ reason, ownerNotice? }` (`ownerNotice` is required when the grant is a switch-off: the
 * owners are told the feature is back). Answers `{ grant, ownersEmailed, stillOff }`, or 400 / 404 /
 * 409. A non-empty `stillOff` names the other switch-offs of the same feature still in force: the
 * feature is still off, and the owners were NOT told it is back (`ownersEmailed` null).
 */
export async function POST(req: Request, { params }: { params: Promise<{ grantId: string }> }): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await ledgerStaffCaller(req, body);
	if (caller.refused) return caller.refused;
	const fields = typeof body === "object" && body !== null ? body : {};
	const parsed = revokeGrantInput.safeParse({ ...fields, grantId: (await params).grantId });
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "invalid request body" }, { status: 400 });
	}
	const result = await revokeLedgerGrant(parsed.data, caller.email, new Date());
	if (!result.ok) return fresh({ error: result.reason }, REFUSAL_STATUS[result.reason]);
	return fresh({ grant: result.grant, ownersEmailed: result.ownersEmailed, stillOff: result.stillOff });
}
