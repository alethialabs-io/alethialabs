// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What every platform Enterprise route (#8079) shares: the operator-plane gate and the acting staff
// member.
//
// The same authority as the gift routes (../gifts/shared.ts) and the privacy routes
// (../privacy/shared.ts): the call must carry `PLATFORM_PROVISION_SECRET`, which only the staff app
// holds (unset → 503, wrong → 401), and the acting staff member is the email in the forwarded
// Cloudflare Access token, verified here — never a value in the body. A body that names its own actor
// is refused. Both checks run before any lead is read.

import { NextResponse } from "next/server";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import { refuseCallerNamedActor, refusePlatformCaller } from "../privacy/shared";

/** The staff member an Enterprise call acts as, or the refusal to answer with. */
export async function enterpriseStaffCaller(
	req: Request,
	body?: unknown,
): Promise<{ email: string; refused?: never } | { email?: never; refused: NextResponse }> {
	const gate = refusePlatformCaller(req);
	if (gate) return { refused: gate };
	const named = body === undefined ? null : refuseCallerNamedActor(body);
	if (named) return { refused: named };
	const email = await verifiedStaffEmail(req);
	if (!email) {
		return {
			refused: NextResponse.json(
				{ error: "the staff member's Access token is missing or did not verify" },
				{ status: 401 },
			),
		};
	}
	return { email: email.toLowerCase() };
}

/** A JSON answer that is never cached: a lead changes under every act. */
export function fresh(body: unknown, status = 200): NextResponse {
	return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** A 400 naming the first validation issue. */
export function badRequest(issues: readonly { message: string }[], fallback: string): NextResponse {
	return NextResponse.json({ error: issues[0]?.message ?? fallback }, { status: 400 });
}
