// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8081): store a countersigned order form PDF for a contract activation. Gate and
// authority: ../shared.ts. The logic is lib/enterprise-plan/order-forms.ts.

import { NextResponse } from "next/server";
import { orderFormUploadRefusal, storeOrderForm } from "@/lib/enterprise-plan/order-forms";
import { log } from "@/lib/observability/log";
import { enterpriseStaffCaller, fresh } from "../shared";

export const dynamic = "force-dynamic";

/** Refusal → HTTP status. */
const REFUSAL_STATUS = { empty: 400, too_large: 413, not_pdf: 415 } as const;

/**
 * Stores the PDF sent as multipart field `file`. Answers 201 `{ orderForm: { key, bytes, sha256 } }`;
 * the key is what a contract activation names.
 */
export async function POST(req: Request): Promise<NextResponse> {
	const caller = await enterpriseStaffCaller(req, undefined, "mutate");
	if (caller.refused) return caller.refused;
	const form = await req.formData().catch(() => null);
	const file = form?.get("file");
	if (!file || typeof file === "string") return NextResponse.json({ error: "Missing 'file' field" }, { status: 400 });
	const bytes = new Uint8Array(await file.arrayBuffer());
	const refusal = orderFormUploadRefusal(bytes);
	if (refusal) return fresh({ error: refusal }, REFUSAL_STATUS[refusal]);
	try {
		const stored = await storeOrderForm(bytes);
		return fresh({ orderForm: { key: stored.key, bytes: stored.bytes, sha256: stored.sha256 } }, 201);
	} catch (err) {
		log.error("[enterprise] order form upload failed", { err });
		return fresh({ error: "The order form couldn't be stored. Try again in a moment." }, 500);
	}
}
