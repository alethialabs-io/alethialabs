// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The countersigned order form of an Enterprise activation (#8081), for its admin contact only: the
// "Open PDF" of step 1. The person is the browser session's; lib/enterprise-plan/activate.ts decides
// whether they are the activation's verified contact. Nobody else gets the bytes, and the answer is
// never cached.

import { NextResponse } from "next/server";
import { getOwner } from "@/lib/auth/owner";
import { deploymentMode } from "@/lib/billing/config";
import { activationViewer, orderFormForContact } from "@/lib/enterprise-plan/activate";

export const dynamic = "force-dynamic";

/** Refusal → HTTP status. */
function statusFor(reason: string): number {
	if (reason === "not_signed_in") return 401;
	if (reason === "wrong_account" || reason === "email_unverified") return 403;
	if (reason === "expired" || reason === "revoked") return 410;
	return 404;
}

/** Answers the PDF, or `{ error }`. */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }): Promise<NextResponse> {
	if (deploymentMode() !== "hosted") return NextResponse.json({ error: "not_found" }, { status: 404 });
	const userId = await getOwner();
	const who = userId ? await activationViewer(userId) : null;
	const result = await orderFormForContact((await params).token, who);
	if (!result.ok) {
		return NextResponse.json({ error: result.reason }, { status: statusFor(result.reason), headers: { "cache-control": "no-store" } });
	}
	const name = result.reference.replace(/[^A-Za-z0-9._-]/g, "_");
	return new NextResponse(Buffer.from(result.bytes), {
		status: 200,
		headers: {
			"content-type": "application/pdf",
			"content-disposition": `inline; filename="order-form-${name}.pdf"`,
			"cache-control": "private, no-store",
			"x-content-type-options": "nosniff",
		},
	});
}
