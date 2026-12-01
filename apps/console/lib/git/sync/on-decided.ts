// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one call site the approval engine reaches the merge sync through (#8435): the console's decision
// action (app/server/actions/approvals.ts) calls this AFTER the decision committed. It is deliberately
// thin — it filters on the decided row it is handed and loads the sync (decided.ts, which pulls in the
// project actions) only for a deploy request a `cli_session` credential made, which is the only kind
// the sync asks for. Best-effort: the decision is already recorded, so nothing here may fail it.

import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import { log } from "@/lib/observability/log";

/** The fields of a decided approval this reads. */
export type DecidedApproval = Pick<ApplyApproval, "id" | "operation" | "requester_credential" | "status">;

/**
 * Hands a committed decision to the merge sync when it could be one of the sync's requests: an
 * approved one deploys, a rejected one updates the merge's check. Logs and never throws.
 */
export async function afterApprovalDecided(approval: DecidedApproval): Promise<void> {
	if (approval.operation !== "deploy" || approval.requester_credential !== "cli_session") return;
	if (approval.status !== "approved" && approval.status !== "rejected") return;
	try {
		const { advanceAfterSyncApprovalDecided } = await import("./decided");
		await advanceAfterSyncApprovalDecided(approval.id);
	} catch (err) {
		log.warn("[git-sync] acting on an approval decision failed", { err, approvalId: approval.id });
	}
}
