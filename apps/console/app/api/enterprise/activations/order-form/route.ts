// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The countersigned order form of an Enterprise activation (#8081), for its admin contact only: the
// "Open PDF" of step 1. The person is the browser session's; lib/enterprise-plan/activate.ts decides
// whether they are the activation's verified contact. Nobody else gets the bytes, and the answer is
// never cached.
//
// THE TOKEN IS IN THE BODY (#8227): `POST { token }`, never a path segment, so the activation link is
// not written to access logs or sent on in a Referer. The page fetches the PDF and shows it as a blob.

import { NextResponse } from "next/server";
import { z } from "zod";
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

/** The body. */
const orderFormRequest = z.object({ token: z.string().min(1).max(200) });

/** Answers the PDF for `{ token }`, or `{ error }`. */
export async function POST(req: Request): Promise<NextResponse> {
	if (deploymentMode() !== "hosted") return NextResponse.json({ error: "not_found" }, { status: 404 });
	const parsed = orderFormRequest.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
	const userId = await getOwner();
	const who = userId ? await activationViewer(userId) : null;
	const result = await orderFormForContact(parsed.data.token, who);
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
