// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#7984): staff gift codes. POST creates one and returns its code ONCE; GET lists
// them, newest first, keyset-paged. Gate and authority: ./shared.ts. The logic is lib/gifts/staff.ts.

import { NextResponse } from "next/server";
import { getAuthConfig } from "@/lib/config/auth";
import { sendGiftReceivedEmail } from "@/lib/email/gift-email";
import { type CreatedGift, createGift, createGiftInput, giftExpiryRefusal, listGifts, listGiftsInput } from "@/lib/gifts/staff";
import { log } from "@/lib/observability/log";
import { fresh, giftStaffCaller } from "./shared";

/**
 * Sends the gift-received email for `created` to `to`, and answers whether it went. A failed send
 * never fails the create: the gift exists and its code is in the answer, the only time it is
 * shown, so staff can hand it over themselves. The log names the gift and the failure's kind only,
 * never the code or the address.
 */
async function emailGift(to: string, created: CreatedGift): Promise<boolean> {
	try {
		await sendGiftReceivedEmail(
			{ to, termMonths: created.gift.termMonths, expiresAt: new Date(created.gift.expiresAt), code: created.code },
			getAuthConfig().baseURL,
		);
		return true;
	} catch (err) {
		log.error("[gifts] gift-received email failed", {
			gift_id: created.gift.id,
			error: err instanceof Error ? err.name : "unknown",
		});
		return false;
	}
}

export const dynamic = "force-dynamic";

/**
 * Creates a Pro gift. Body: `{ termMonths: 1 | 3 | 12, plan?: "team", seats?: number | null,
 * note?: string | null, expiresAt?: ISO, recipientEmail?: string | null }` (expiry defaults to 30
 * days). Answers 201 `{ gift, code, emailed }` — the code is never returned again; `emailed` is
 * whether the gift-received email went to `recipientEmail`, null when none was named — or 400
 * `{ error }`. Staff's `note` is private and is never put in the email.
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
	const created = await createGift(caller.email, parsed.data);
	const emailed = parsed.data.recipientEmail ? await emailGift(parsed.data.recipientEmail, created) : null;
	return fresh({ ...created, emailed }, 201);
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
