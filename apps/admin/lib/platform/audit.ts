// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Runs a platform-operator mutation with break-glass WORM discipline: a committed `attempt` row
// (with the REQUIRED reason) is written BEFORE the act — so a mutation that crashes mid-flight is
// still on record — and a `result` row (ok|error) after. Both rows go to platform_audit via the
// service connection; the table's trigger makes them immutable even to that role.
//
// The discipline itself lives in @repo/platform/audit, shared with the console's own operator
// routes; this file only supplies the staff app's service connection.

import { withPlatformAudit as auditAct } from "@repo/platform/audit";
import { platformAudit } from "@repo/platform/schema";
import type { PlatformAuditInput } from "@repo/platform/types";
import { getServiceDb } from "@/lib/db";

/**
 * Runs `run` between an attempt row and a result row in platform_audit.
 *
 * @param actor   the operator's email (from assertPlatformAdmin).
 * @param action  a stable slug, e.g. "grant_enterprise" | "create_enterprise_org" | "revoke_contract".
 * @param orgId   the target org, or null for a create (the id is the result).
 * @param reason  REQUIRED free-text justification — throws if blank.
 */
export async function withPlatformAudit<T>(
	actor: string,
	action: string,
	orgId: string | null,
	reason: string,
	input: PlatformAuditInput,
	run: () => Promise<T>,
): Promise<T> {
	const db = getServiceDb();
	return auditAct(
		(row) => db.insert(platformAudit).values(row),
		{ actor, action, orgId, reason, input },
		run,
	);
}
