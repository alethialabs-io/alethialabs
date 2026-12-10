// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What every platform Enterprise route (#8079) shares: the operator-plane gate, the acting staff
// member, and their role.
//
// The same authority as the gift routes (../gifts/shared.ts) and the privacy routes
// (../privacy/shared.ts): the call must carry `PLATFORM_PROVISION_SECRET`, which only the staff app
// holds (unset → 503, wrong → 401), and the acting staff member is the email in the forwarded
// Cloudflare Access token, verified here — never a value in the body. A body that names its own actor
// is refused. Both checks run before any lead is read.
//
// THE ROLE (#8227). A route that changes anything asks for `admin`; a read is open to `support` too
// (lib/enterprise-plan/staff-role.ts says where the role comes from). A support member's mutation is a
// 403, answered before the body is parsed or anything is read.

import { NextResponse } from "next/server";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import { type StaffRole, staffRoleFor } from "@/lib/enterprise-plan/staff-role";
import { refuseCallerNamedActor, refusePlatformCaller } from "../privacy/shared";

/** What a route needs of its caller: `read` admits support and admin, `mutate` admin only. */
export type StaffAccess = "read" | "mutate";

/** The staff member an Enterprise call acts as, or the refusal to answer with. */
export type EnterpriseStaffCaller =
	| { email: string; role: StaffRole; refused?: never }
	| { email?: never; role?: never; refused: NextResponse };

/**
 * The staff member an Enterprise call acts as. A body, when given, is checked for a self-named actor.
 * `access` defaults to `mutate` when a body is given and `read` otherwise, so a route that forgets to
 * say still refuses support on a write.
 */
export async function enterpriseStaffCaller(
	req: Request,
	body?: unknown,
	access: StaffAccess = body === undefined ? "read" : "mutate",
): Promise<EnterpriseStaffCaller> {
	const gate = await refusePlatformCaller(req);
	if (gate) return { refused: gate };
	const named = body === undefined ? null : refuseCallerNamedActor(body);
	if (named) return { refused: named };
	const verified = await verifiedStaffEmail(req);
	if (!verified) {
		return {
			refused: NextResponse.json(
				{ error: "the staff member's Access token is missing or did not verify" },
				{ status: 401 },
			),
		};
	}
	const email = verified.toLowerCase();
	const role = staffRoleFor(email);
	if (access === "mutate" && role !== "admin") {
		return {
			refused: NextResponse.json(
				{ error: "admin_required", message: "Only a platform admin may change Enterprise leads or activations." },
				{ status: 403, headers: { "cache-control": "no-store" } },
			),
		};
	}
	return { email, role };
}

/** A JSON answer that is never cached: a lead changes under every act. */
export function fresh(body: unknown, status = 200): NextResponse {
	return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** A 400 naming the first validation issue. */
export function badRequest(issues: readonly { message: string }[], fallback: string): NextResponse {
	return NextResponse.json({ error: issues[0]?.message ?? fallback }, { status: 400 });
}
