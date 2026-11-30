// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise plan acts in the platform audit log (#8227). Every act that turns Enterprise on, moves its
// end or ends it is written to `platform_audit` as well as to `enterprise_event`: the platform log is
// where every other operator act on an organization's plan is read (grants, test-org switches), so an
// Enterprise plan change must be found there too.
//
// IN THE ACT'S TRANSACTION. The rows are written on the caller's transaction, after the act, with the
// discipline of @repo/platform/audit (an `attempt` row, then a `result` row). Both commit with the act
// or neither does, so the log never claims an act that rolled back. A refused act writes nothing: it
// changed nothing.
//
// THE ACTOR. A staff act names the verified staff member. An act the admin contact made from their
// activation link names the contact's address. An act of the sweep names `system:enterprise-sweep`.

import { withPlatformAudit } from "@repo/platform/audit";
import type { PlatformAuditInput } from "@repo/platform/types";
import type { Tx } from "@/lib/db";
import { platformAudit } from "@/lib/db/schema";

/** The actor the sweep's own acts are recorded under. */
export const SWEEP_ACTOR = "system:enterprise-sweep";

/** The Enterprise acts the platform log records. */
export type EnterpriseAuditAction =
	| "enterprise_activation_create"
	| "enterprise_activation_resend"
	| "enterprise_activation_revoke"
	| "enterprise_contract_activate"
	| "enterprise_contract_start"
	| "enterprise_contract_lapse"
	| "enterprise_pilot_start"
	| "enterprise_pilot_extend"
	| "enterprise_pilot_end"
	| "enterprise_pro_handover_end";

/** One Enterprise act, as the platform log records it. */
export interface EnterpriseAuditEntry {
	actor: string;
	action: EnterpriseAuditAction;
	orgId: string | null;
	input: PlatformAuditInput;
}

/** The reason recorded with each act: the staff API takes none, so the act names its own record. */
function reasonFor(action: EnterpriseAuditAction): string {
	return `Enterprise plan act (${action}); the detail is in enterprise_event.`;
}

/** Writes the act's `attempt` and `result` rows to `platform_audit` on `tx`. */
export async function recordEnterpriseAudit(tx: Tx, entry: EnterpriseAuditEntry): Promise<void> {
	await withPlatformAudit(
		(row) => tx.insert(platformAudit).values(row),
		{ actor: entry.actor, action: entry.action, orgId: entry.orgId, reason: reasonFor(entry.action), input: entry.input },
		async () => undefined,
	);
}
