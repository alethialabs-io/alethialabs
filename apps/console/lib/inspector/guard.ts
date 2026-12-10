// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The two gates of inspector access (#9136).
//
// 1. CONFINEMENT — {@link refuseInspector}. Every platform route other than the inspector read views
//    goes through `refusePlatformCaller` (app/api/internal/platform/privacy/shared.ts), which calls
//    this after the provisioning bearer. When the forwarded Access token verifies to an email that
//    has ever held an inspector grant, and that email is not a platform admin, the call is refused
//    with 403 `inspector_read_only` before the route reads its body's meaning or touches anything.
//    That is what makes every platform mutation refuse an inspector — and every other platform read
//    too, because an inspector's access is the e-shop records, not the leads, gifts or privacy cases.
//    A call with no forwarded staff identity is not this gate's to judge (the bearer-only routes, such
//    as provision-org, never had one); a lookup that fails is a 503, never an admission.
//
// 2. ADMISSION — {@link inspectorReader}. The read views admit only a caller whose verified email
//    holds a grant open at the clock's instant (lib/inspector/grants.ts `openGrantAt`). After the
//    expiry, or after revocation, every read is a 403 `inspector_grant_inactive`.

import { NextResponse } from "next/server";
import { isPlatformProvisionAuthorized } from "@/lib/auth/internal-auth";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import type { InspectorGrant } from "@/lib/db/schema";
import { staffRoleFor } from "@/lib/enterprise-plan/staff-role";
import { log } from "@/lib/observability/log";
import { grantsForEmail, hasEverHeldGrant, openGrantAt } from "./grants";

/** The error code an inspector's call outside the read views is refused with. */
export const INSPECTOR_READ_ONLY = "inspector_read_only";

/** The error code a read is refused with once no grant is open. */
export const INSPECTOR_GRANT_INACTIVE = "inspector_grant_inactive";

/** A JSON answer that is never cached. */
function noStore(body: unknown, status: number): NextResponse {
	return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
 * The provisioning-bearer gate every platform route shares: unset secret → 503, wrong or missing
 * bearer → 401, null when the caller is the staff app.
 */
export function refuseNonStaffApp(req: Request): NextResponse | null {
	if (!process.env.PLATFORM_PROVISION_SECRET) {
		return NextResponse.json(
			{ error: "platform provisioning not configured (PLATFORM_PROVISION_SECRET unset)" },
			{ status: 503 },
		);
	}
	if (!isPlatformProvisionAuthorized(req)) {
		return NextResponse.json({ error: "unauthorized" }, { status: 401 });
	}
	return null;
}

/**
 * The confinement gate (see the header): a 403 when the forwarded staff identity is an inspector, a
 * 503 when that cannot be established, null otherwise.
 */
export async function refuseInspector(req: Request): Promise<NextResponse | null> {
	const email = await verifiedStaffEmail(req);
	if (!email) return null;
	if (staffRoleFor(email) === "admin") return null;
	let inspector: boolean;
	try {
		inspector = await hasEverHeldGrant(email);
	} catch (err) {
		log.error("[inspector] could not read the inspector grants; refusing the platform call", { err });
		return noStore({ error: "the staff member's role could not be established" }, 503);
	}
	if (!inspector) return null;
	return noStore(
		{ error: INSPECTOR_READ_ONLY, message: "An inspector reads the e-shop records only; this action is not available." },
		403,
	);
}

/** The inspector a read view acts for, or the refusal to answer with. */
export type InspectorReader =
	| { email: string; grant: InspectorGrant; refused?: never }
	| { email?: never; grant?: never; refused: NextResponse };

/**
 * The admission gate (see the header): the bearer, then a verified identity, then a grant open at
 * `now`. 401 without an identity, 403 without an open grant.
 */
export async function inspectorReader(req: Request, now: Date): Promise<InspectorReader> {
	const gate = refuseNonStaffApp(req);
	if (gate) return { refused: gate };
	const email = await verifiedStaffEmail(req);
	if (!email) {
		return { refused: noStore({ error: "the staff member's Access token is missing or did not verify" }, 401) };
	}
	const grant = openGrantAt(await grantsForEmail(email), now);
	if (!grant) {
		return {
			refused: noStore(
				{ error: INSPECTOR_GRANT_INACTIVE, message: "No inspector grant is open for this person: it expired, was revoked, or never existed." },
				403,
			),
		};
	}
	return { email: email.toLowerCase(), grant };
}

/** The platform admin a grant-management call acts as, or the refusal to answer with. */
export type InspectorAdmin = { email: string; refused?: never } | { email?: never; refused: NextResponse };

/**
 * The gate of the grant-management routes: the bearer, the confinement gate (an inspector cannot
 * grant or revoke), a verified identity, then `PLATFORM_ADMIN_EMAILS` — only an admin records or
 * ends a grant. A body that names its own actor is refused, as on every other platform route.
 */
export async function inspectorAdmin(req: Request, body?: unknown): Promise<InspectorAdmin> {
	const gate = refuseNonStaffApp(req) ?? (await refuseInspector(req));
	if (gate) return { refused: gate };
	if (typeof body === "object" && body !== null && "actorUserId" in body) {
		return {
			refused: noStore({ error: "actorUserId is not accepted: the acting staff member is taken from the Access token" }, 400),
		};
	}
	const email = await verifiedStaffEmail(req);
	if (!email) {
		return { refused: noStore({ error: "the staff member's Access token is missing or did not verify" }, 401) };
	}
	if (staffRoleFor(email) !== "admin") {
		return { refused: noStore({ error: "admin_required", message: "Only a platform admin may grant or revoke inspector access." }, 403) };
	}
	return { email: email.toLowerCase() };
}
