// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// After the sync: what happens to each environment the merge changed (spec git-app-pr-loop.md §4.4).
//
//   every condition of §4.6 holds
//     → the merge is the approval: the loop requests it and the merger decides it (approval.ts),
//       then a DEPLOY of the REVIEWED plan — the pull request's candidate PLAN — is queued through
//       `provisionProject`, which consumes it at the queue gate and binds the deploy to that plan's
//       digest. If the deploy is refused there (the synced design no longer matches the reviewed
//       plan, a quota), the approval is voided and the environment takes the other road.
//   otherwise
//     → a PLAN of the synced design is queued, and when it ends (`advanceAfterSyncPlan`) an approval
//       request for it waits in the console. No DEPLOY is queued.
//
// Both roads are keyed by (merge commit, environment), so a redelivery queues nothing twice. No road
// queues a DESTROY: a merge has no destroy (decision M25).

import type { Actor } from "@/lib/authz/types";
import type { Job } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import type { MergeApprovalResult } from "./approval";
import { type MergeApprovalBlocker, type MergeApprovalInput, mergeApprovalBlockers } from "./conditions";
import { syncApprovalKey, syncPlanStoredKey } from "./keys";
import type { MergedPullRequest } from "./store";
import type { SyncEnvironmentLine } from "./summary";

/** The collaborators of the deploy road, replaceable in tests. */
export interface SyncDeployDeps {
	requestMergeApproval: (actor: Actor, planJobId: string, mergerUserId: string | null, reason: string) => Promise<MergeApprovalResult>;
	voidMergeApproval: (actor: Actor, approvalId: string) => Promise<void>;
	/** Queues the plan-bound DEPLOY of `planJobId` as `actor`, consuming `approvalId`. Throws when refused. */
	provision: (
		actor: Actor,
		input: { projectId: string; environmentId: string; planJobId: string; approvalId: string; key: string },
	) => Promise<void>;
	/** Queues a PLAN of the stored (synced) design as `actor`. Throws when refused. */
	planSyncedDesign: (actor: Actor, input: { projectId: string; environmentId: string; key: string }) => Promise<void>;
}

/** One environment the sync changed, with the facts the conditions are evaluated over. */
export interface SyncedEnvironment {
	environmentId: string;
	name: string;
	conditions: MergeApprovalInput;
}

/** The requester's note on a merge's approval: the pull request, nothing from the repository. */
export function mergeApprovalReason(pr: Pick<MergedPullRequest, "number" | "mergeSha">): string {
	return `Merged pull request #${pr.number} (${pr.mergeSha.slice(0, 12)})`;
}

/** Sends one environment down the road its conditions decide, and says where it went. */
export async function routeEnvironmentDeploy(
	actor: Actor,
	pr: Pick<MergedPullRequest, "number" | "mergeSha" | "project">,
	env: SyncedEnvironment,
	deps: SyncDeployDeps,
): Promise<SyncEnvironmentLine> {
	const key = syncApprovalKey(pr.mergeSha, env.environmentId);
	const blockers: MergeApprovalBlocker[] = mergeApprovalBlockers(env.conditions);
	const reviewed = env.conditions.plan;
	if (blockers.length === 0 && reviewed?.planJobId && env.conditions.merger.userId) {
		let approvalId: string | null = null;
		try {
			const approval = await deps.requestMergeApproval(actor, reviewed.planJobId, env.conditions.merger.userId, mergeApprovalReason(pr));
			approvalId = approval.approvalId;
			if (!approval.approved) {
				// The org's policy would not let the merger approve it: the request waits in the console.
				return { name: env.name, route: "awaiting_approval", blockers: ["merger_cannot_approve"] };
			}
			await deps.provision(actor, {
				projectId: pr.project.projectId,
				environmentId: env.environmentId,
				planJobId: reviewed.planJobId,
				approvalId,
				key,
			});
			return { name: env.name, route: "deploying" };
		} catch (err) {
			log.warn("[git-sync] the merge's deploy was not queued; planning the synced design instead", {
				err,
				environmentId: env.environmentId,
			});
			if (approvalId) await deps.voidMergeApproval(actor, approvalId).catch(() => undefined);
			blockers.push("deploy_refused");
		}
	}
	try {
		await deps.planSyncedDesign(actor, { projectId: pr.project.projectId, environmentId: env.environmentId, key });
		return { name: env.name, route: "planning", blockers };
	} catch (err) {
		log.warn("[git-sync] planning the synced design was refused", { err, environmentId: env.environmentId });
		return { name: env.name, route: "not_queued", blockers };
	}
}

/** The fields of an ended job the sync's PLAN road reads. */
export type SyncPlanJobFields = Pick<Job, "id" | "job_type" | "project_id" | "environment_id" | "user_id" | "idempotency_key">;

/** The collaborators of {@link advanceAfterSyncPlan}, replaceable in tests. */
export interface SyncPlanEndDeps {
	pullRequestOfLastSync: (projectId: string) => Promise<string | null>;
	loadMergedPullRequest: (pullRequestId: string) => Promise<MergedPullRequest | null>;
	loopActor: (installedBy: string, orgId: string) => Promise<Actor | null>;
	requestMergeApproval: SyncDeployDeps["requestMergeApproval"];
}

/**
 * After a PLAN ended: when it is the plan the sync of the project's LAST merge queued for this
 * environment (its key is that merge's key, queued by the loop's actor) and it succeeded, requests
 * the approval of its deploy — pending, for a person in the console. Every other job changes nothing,
 * and nothing here queues a DEPLOY.
 */
export async function advanceAfterSyncPlan(
	job: SyncPlanJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: SyncPlanEndDeps,
): Promise<"requested" | "ignored"> {
	if (job.job_type !== "PLAN" || status !== "SUCCESS") return "ignored";
	if (!job.project_id || !job.environment_id || !job.idempotency_key) return "ignored";
	const pullRequestId = await deps.pullRequestOfLastSync(job.project_id);
	if (!pullRequestId) return "ignored";
	const pr = await deps.loadMergedPullRequest(pullRequestId);
	if (!pr || pr.project.projectId !== job.project_id || pr.lastSyncedSha !== pr.mergeSha) return "ignored";
	if (job.idempotency_key !== syncPlanStoredKey(pr.mergeSha, job.environment_id)) return "ignored";
	const actor = await deps.loopActor(pr.installedBy, pr.orgId);
	if (!actor || actor.userId !== job.user_id) return "ignored";
	await deps.requestMergeApproval(actor, job.id, null, mergeApprovalReason(pr));
	return "requested";
}
