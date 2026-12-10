// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the two test-organization routes (#7985) share: the operator-plane gate, the acting staff
// member, the organization a body names, and how a refusal is answered.
//
// THE GATE is the platform privacy routes' (../privacy/shared.ts), plus the staff app's ACT rule:
// the call carries `PLATFORM_PROVISION_SECRET` (unset → 503, wrong → 401), and the staff member is
// the one the forwarded Cloudflare Access token names once it verifies (lib/auth/staff-access.ts;
// outside production SUPPORT_ADMIN_DEV_EMAIL stands in). That email must be on
// `PLATFORM_ADMIN_EMAILS` (403 otherwise): flagging an organization changes what its billing may be
// set to, which is an operator act, not a support read. The actor is never taken from the body.

import { NextResponse } from "next/server";
import { z } from "zod";
import { refusePlatformCaller } from "@/app/api/internal/platform/privacy/shared";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import { log } from "@/lib/observability/log";
import { ProvisionError } from "@/lib/platform/provision";
import { orgIdForSlug, TestOrgRefusal } from "@/lib/test-org/operations";
import { isPlatformAdminEmail } from "@/lib/test-org/platform-admin";

/** The body fields naming an organization — by id or by slug, exactly one — and the audit reason. */
export const orgRefFields = {
	orgId: z.string().uuid().optional(),
	slug: z.string().trim().min(1).max(64).optional(),
	/** Recorded in platform_audit. */
	reason: z.string().trim().min(1).max(500),
};

/** Whether a body names its organization exactly once. */
export function namesOneOrg(b: { orgId?: string; slug?: string }): boolean {
	return (b.orgId === undefined) !== (b.slug === undefined);
}

/** The refinement message for {@link namesOneOrg}. */
export const ONE_ORG = { message: "name the organization by orgId or by slug, not both" };

/**
 * Runs the gate and establishes the acting staff member. Answers the staff email, or the refusal to
 * return: 503 / 401 from the provisioning bearer, 401 when no staff identity verifies, 403 when the
 * verified email is not on `PLATFORM_ADMIN_EMAILS`.
 */
export async function actingOperator(
	req: Request,
): Promise<{ email: string; refused?: never } | { email?: never; refused: NextResponse }> {
	const refused = await refusePlatformCaller(req);
	if (refused) return { refused };
	const email = await verifiedStaffEmail(req);
	if (!email) {
		return {
			refused: NextResponse.json(
				{ error: "the staff member's Access token is missing or did not verify" },
				{ status: 401 },
			),
		};
	}
	if (!isPlatformAdminEmail(email)) {
		return {
			refused: NextResponse.json({ error: "platform operator only" }, { status: 403 }),
		};
	}
	return { email };
}

/** The organization id a body names, or the 404 to return when its slug names none. */
export async function resolveOrg(ref: {
	orgId?: string;
	slug?: string;
}): Promise<{ orgId: string; refused?: never } | { orgId?: never; refused: NextResponse }> {
	if (ref.orgId) return { orgId: ref.orgId };
	const orgId = ref.slug ? await orgIdForSlug(ref.slug) : null;
	if (!orgId) {
		return { refused: NextResponse.json({ error: "organization not found" }, { status: 404 }) };
	}
	return { orgId };
}

/**
 * Turns an operation's failure into a response. A refusal written for the operator keeps its text
 * (409); anything else is logged and answered with a fixed sentence, since its message was written
 * for nobody.
 */
export function operationRefusal(err: unknown): NextResponse {
	if (err instanceof TestOrgRefusal || err instanceof ProvisionError) {
		return NextResponse.json({ error: err.message }, { status: 409 });
	}
	log.error("[test-org] a platform test-organization operation failed", { err });
	return NextResponse.json(
		{ error: "The operation could not be completed; the console log has the cause." },
		{ status: 500 },
	);
}
