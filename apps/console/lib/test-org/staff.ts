// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who counts as PLATFORM STAFF for the test-organization surface (#7985).
//
// The rule is the staff app's (apps/admin/lib/auth/staff.ts `isPlatformAdmin`): an email on the
// act-capable `PLATFORM_ADMIN_EMAILS` allowlist. Two callers reach it with two identities:
//
//   · the internal platform routes, from the staff member's VERIFIED Cloudflare Access token
//     (lib/auth/staff-access.ts) — the same identity the privacy routes act as;
//   · the console switcher, from the signed-in COOKIE SESSION. The console is not behind Access, so
//     here the identity is the Better Auth session's user, and only when that account's email is
//     verified. A token-bound actor (the MCP path, runWithActor) is refused outright: the switcher is
//     a person in a browser, never a client acting on a person's behalf.
//
// An unset allowlist means nobody is staff (fail closed).

import "server-only";
import { eq } from "drizzle-orm";
import { getInjectedActor } from "@/lib/authz/actor-context";
import { getViewer } from "@/lib/auth/owner";
import { getServiceDb } from "@/lib/db";
import { user } from "@/lib/db/schema";
import { isPlatformAdminEmail, platformAdminAllowlist } from "./platform-admin";

/** A platform staff member, as the console identified them. */
export interface PlatformStaff {
	userId: string;
	/** Lowercased. */
	email: string;
}

/**
 * The signed-in person, when they are platform staff: a cookie session (not a token-bound actor)
 * whose account email is verified and on `PLATFORM_ADMIN_EMAILS`. Null otherwise. The allowlist is
 * checked first and then against the session's own email, so a non-staff session costs no query;
 * only a session that names an allowlisted address is re-read from the account row, which is what
 * decides (its current email, and whether it is verified).
 */
export async function sessionPlatformStaff(): Promise<PlatformStaff | null> {
	if (platformAdminAllowlist().length === 0) return null;
	if (getInjectedActor()) return null;
	const viewer = await getViewer();
	if (!viewer || !isPlatformAdminEmail(viewer.email)) return null;
	const [row] = await getServiceDb()
		.select({ email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, viewer.id))
		.limit(1);
	if (!row?.emailVerified || !isPlatformAdminEmail(row.email)) return null;
	return { userId: viewer.id, email: row.email.trim().toLowerCase() };
}
