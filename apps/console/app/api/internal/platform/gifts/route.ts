// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#7984): staff gift codes. POST creates one and returns its code ONCE; GET lists
// them, newest first, keyset-paged. Gate and authority: ./shared.ts. The logic is lib/gifts/staff.ts.

import { NextResponse } from "next/server";
import { createGift, createGiftInput, giftExpiryRefusal, listGifts, listGiftsInput } from "@/lib/gifts/staff";
import { fresh, giftStaffCaller } from "./shared";

export const dynamic = "force-dynamic";

/**
 * Creates a Pro gift. Body: `{ termMonths: 1 | 3 | 12, plan?: "team", seats?: number | null,
 * note?: string | null, expiresAt?: ISO }` (expiry defaults to 30 days). Answers 201 `{ gift, code }` —
 * the code is never returned again — or 400 `{ error }`.
 */
export async function POST(req: Request): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await giftStaffCaller(req, body);
	if (caller.refused) return caller.refused;
	const parsed = createGiftInput.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "invalid request body" }, { status: 400 });
	}
	const expiry = giftExpiryRefusal(parsed.data.expiresAt, new Date());
	if (expiry) return NextResponse.json({ error: expiry }, { status: 400 });
	return fresh(await createGift(caller.email, parsed.data), 201);
}

/** Lists gifts. Query: `status` (issued, redeemed, revoked, expired), `before` (ISO cursor), `limit`. */
export async function GET(req: Request): Promise<NextResponse> {
	const caller = await giftStaffCaller(req);
	if (caller.refused) return caller.refused;
	const url = new URL(req.url);
	const limit = url.searchParams.get("limit");
	const parsed = listGiftsInput.safeParse({
		status: url.searchParams.get("status") ?? undefined,
		before: url.searchParams.get("before") ?? undefined,
		limit: limit === null ? undefined : Number(limit),
	});
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "invalid query" }, { status: 400 });
	}
	return fresh(await listGifts(parsed.data));
}
