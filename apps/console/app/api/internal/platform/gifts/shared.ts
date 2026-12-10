// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What every platform gift route (#7984) shares: the operator-plane gate and the acting staff member.
//
// The same authority as the privacy routes (../privacy/shared.ts): the call must carry
// `PLATFORM_PROVISION_SECRET`, which only the staff app holds (unset → 503, wrong → 401), and the
// acting staff member is the email in the forwarded Cloudflare Access token, verified here — never a
// value in the body. Staff are not console users, so the verified email is what the gift's record
// and its `plan_credit_event` trail name. A body that names its own actor is refused.

import { NextResponse } from "next/server";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import { refuseCallerNamedActor, refusePlatformCaller } from "../privacy/shared";

/** The staff member a gift call acts as, or the refusal to answer with. */
export async function giftStaffCaller(
	req: Request,
	body?: unknown,
): Promise<{ email: string; refused?: never } | { email?: never; refused: NextResponse }> {
	const gate = await refusePlatformCaller(req);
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
	return { email };
}

/** A JSON answer that is never cached: a gift changes under every act. */
export function fresh(body: unknown, status = 200): NextResponse {
	return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}
