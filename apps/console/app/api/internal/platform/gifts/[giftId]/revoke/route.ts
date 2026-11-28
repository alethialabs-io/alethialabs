// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#7984): revoke an unredeemed staff gift. Gate and authority: ../../shared.ts.

import { NextResponse } from "next/server";
import { revokeGift, revokeGiftInput } from "@/lib/gifts/staff";
import { fresh, giftStaffCaller } from "../../shared";

export const dynamic = "force-dynamic";

/** Refusal reason → HTTP status. */
const REFUSAL_STATUS = { not_found: 404, already_redeemed: 409, already_revoked: 409, expired: 409 } as const;

/** Revokes the gift. Answers `{ gift }`, or `{ error: reason }` with 404/409. */
export async function POST(req: Request, { params }: { params: Promise<{ giftId: string }> }): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => ({}));
	const caller = await giftStaffCaller(req, body);
	if (caller.refused) return caller.refused;
	const parsed = revokeGiftInput.safeParse({ giftId: (await params).giftId });
	if (!parsed.success) return NextResponse.json({ error: "Not a gift id." }, { status: 400 });
	const result = await revokeGift(caller.email, parsed.data.giftId);
	if (!result.ok) return fresh({ error: result.reason }, REFUSAL_STATUS[result.reason]);
	return fresh({ gift: result.gift });
}
