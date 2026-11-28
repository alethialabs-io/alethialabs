// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#7984): one staff gift. Gate and authority: ../shared.ts.

import { NextResponse } from "next/server";
import { z } from "zod";
import { readGift } from "@/lib/gifts/staff";
import { fresh, giftStaffCaller } from "../shared";

export const dynamic = "force-dynamic";

/** The gift, as staff read it (never its code). */
export async function GET(req: Request, { params }: { params: Promise<{ giftId: string }> }): Promise<NextResponse> {
	const caller = await giftStaffCaller(req);
	if (caller.refused) return caller.refused;
	const id = z.uuid().safeParse((await params).giftId);
	if (!id.success) return NextResponse.json({ error: "Not a gift id." }, { status: 400 });
	const gift = await readGift(id.data);
	if (!gift) return NextResponse.json({ error: "no such gift" }, { status: 404 });
	return fresh({ gift });
}
