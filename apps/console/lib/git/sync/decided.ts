// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// After a person decides an approval request a merge's sync left in the console (#8435).
//
// The sync leaves a request PENDING in two cases (deploy.ts): the merge failed a §4.6 condition, so a
// fresh PLAN of the synced design was queued and its end requested the deploy's approval; or every
// condition held but the org's policy would not let the merger approve, so the request for the
// reviewed plan waits. Either way a person approving it in the console is the decision the merge could
// not make, and it should lead to the DEPLOY the merge would have queued — exactly once, the same way:
//
//   - through `provisionProject`, as the loop's actor (the request's own requester, so the queue gate
//     accepts it), presenting the approval, which the gate CONSUMES in the transaction that inserts the
//     DEPLOY (lib/approvals/gate.ts). The gate re-checks everything the approval binds — org, project,
//     environment, requester, plan digest, currency — so this adds no authority; a refusal there queues
//     nothing and leaves the approval approved for a person to use from the console.
//   - under the merge's DEPLOY approval key (keys.ts, `syncApprovalKey`), which admits one DEPLOY per
//     (merge commit, environment) and answers a repeat with the job already queued. So a re-delivered
//     decision, two racing deliveries, or an approval already consumed queue nothing more.
//
// A rejected request queues nothing. Both outcomes refresh the merge's sync check (refresh.ts).
//
// Only requests the SYNC asked for are acted on: a deploy approval requested by the loop's actor under
// its `cli_session` credential, for the plan its fallback queued under this merge's key, or for the pull
// request's reviewed plan at the merged head — of the project's LAST synced merge. Any other approval
// (an agent's, a CLI user's, an older merge's) is left to whoever asked for it.

import type { Actor } from "@/lib/authz/types";
import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import { log } from "@/lib/observability/log";
import type { SyncDeployDeps } from "./deploy";
import { syncApprovalKey, syncPlanStoredKey } from "./keys";
import { refreshSyncCheck } from "./refresh";
import {
	loadMergedPullRequest,
	loadSyncApproval,
	type MergedPullRequest,
	pullRequestOfLastSync,
	reviewedPlansForHead,
	type SyncApprovalFacts,
} from "./store";
import { defaultMergeSyncDeps } from "./sync";

/** The collaborators of {@link advanceAfterSyncApprovalDecided}, replaceable in tests. */
export interface SyncDecisionDeps {
	loadSyncApproval: (approvalId: string) => Promise<SyncApprovalFacts | null>;
	pullRequestOfLastSync: (projectId: string) => Promise<string | null>;
	loadMergedPullRequest: (pullRequestId: string) => Promise<MergedPullRequest | null>;
	loopActor: (installedBy: string, orgId: string) => Promise<Actor | null>;
	reviewedPlansForHead: typeof reviewedPlansForHead;
	provision: SyncDeployDeps["provision"];
	refreshCheck: (pullRequestId: string) => Promise<unknown>;
}

/** The production collaborators. */
export const defaultSyncDecisionDeps: SyncDecisionDeps = {
	loadSyncApproval,
	pullRequestOfLastSync,
	loadMergedPullRequest,
	loopActor,
	reviewedPlansForHead,
	provision: (actor, input) => defaultMergeSyncDeps.provision(actor, input),
	refreshCheck: (pullRequestId) => refreshSyncCheck(pullRequestId),
};

/**
 * What a decision came to.
 *
 *   - `ignored`          — not a request the sync asked for, or not decided (still pending, expired).
 *   - `deploying`        — approved; the DEPLOY is queued (or a repeat found the one already queued).
 *   - `already_consumed` — approved and already used by a DEPLOY; nothing more is queued.
 *   - `not_queued`       — approved, but `provisionProject` refused; the approval stays approved.
 *   - `rejected`         — rejected; nothing is queued.
 */
export type SyncDecisionOutcome = "ignored" | "deploying" | "already_consumed" | "not_queued" | "rejected";

/** True when `approval` is the deploy request the sync of `pr` asked for in its environment. */
async function isSyncRequest(
	approval: SyncApprovalFacts,
	pr: MergedPullRequest,
	deps: SyncDecisionDeps,
): Promise<boolean> {
	const isFallbackPlan =
		approval.planJobKey === syncPlanStoredKey(pr.mergeSha, approval.environmentId) &&
		approval.planJobUserId === approval.requesterUserId;
	if (isFallbackPlan) return true;
	const reviewed = await deps.reviewedPlansForHead(pr.pullRequestId, pr.headSha);
	return reviewed.get(approval.environmentId)?.planJobId === approval.planJobId;
}

/**
 * Acts on the decision of approval `approvalId`: when it is a request the project's last merge sync
 * left in the console and it was approved, queues that environment's DEPLOY once, consuming it; when
 * rejected, queues nothing. Refreshes the merge's sync check after either. Safe to call any number of
 * times for one decision.
 */
export async function advanceAfterSyncApprovalDecided(
	approvalId: string,
	deps: SyncDecisionDeps = defaultSyncDecisionDeps,
): Promise<SyncDecisionOutcome> {
	const approval = await deps.loadSyncApproval(approvalId);
	if (!approval || approval.operation !== "deploy" || approval.requesterCredential !== "cli_session") return "ignored";
	const decided = approval.status === "approved" || approval.status === "consumed" || approval.status === "rejected";
	if (!decided) return "ignored";
	const pullRequestId = await deps.pullRequestOfLastSync(approval.projectId);
	if (!pullRequestId) return "ignored";
	const pr = await deps.loadMergedPullRequest(pullRequestId);
	if (!pr || !pr.installationActive || pr.project.projectId !== approval.projectId || pr.lastSyncedSha !== pr.mergeSha) {
		return "ignored";
	}
	if (!(await isSyncRequest(approval, pr, deps))) return "ignored";
	const actor = await deps.loopActor(pr.installedBy, pr.orgId);
	// The DEPLOY is queued as the request's requester, or the gate would refuse the approval anyway.
	if (!actor || actor.userId !== approval.requesterUserId) return "ignored";

	let outcome: SyncDecisionOutcome;
	if (approval.status === "rejected") {
		outcome = "rejected";
	} else if (approval.consumed) {
		outcome = "already_consumed";
	} else {
		try {
			await deps.provision(actor, {
				projectId: approval.projectId,
				environmentId: approval.environmentId,
				planJobId: approval.planJobId,
				approvalId: approval.approvalId,
				key: syncApprovalKey(pr.mergeSha, approval.environmentId),
			});
			outcome = "deploying";
		} catch (err) {
			// A quota, a stale plan, the gate: the approval stays approved, the console has the rest.
			log.warn("[git-sync] the approved fallback's deploy was not queued", { err, approvalId });
			outcome = "not_queued";
		}
	}
	await deps.refreshCheck(pullRequestId).catch((err) =>
		log.warn("[git-sync] refreshing the sync check failed", { err, pullRequestId }),
	);
	return outcome;
}
