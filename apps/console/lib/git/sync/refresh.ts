// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Moving the "Alethia sync" check forward after the sync itself (#8435): when the fallback PLAN of a
// synced environment ends, when a person decides its approval request (and its DEPLOY is queued), and
// when a DEPLOY the merge led to ends.
//
// The check is RE-READ, not patched: the environments the merge changed come from the sync's own
// DESIGN_FILE job, and each one's route from the jobs the loop's actor queued under the merge's
// approval keys and the approval that actor requested (store.ts, `syncEnvironmentStates`). So any
// number of refreshes, in any order, say the same thing for the same state, and a redelivered event
// cannot move the check backwards. What the refresh cannot re-read is WHY an environment fell back —
// the §4.6 blockers are a judgement made at merge time — so the first check carries them and a refresh
// states only where each environment stands now.
//
// A refresh only ever describes the project's LAST synced merge: a merge a later one superseded keeps
// the check it was given.

import type { Actor } from "@/lib/authz/types";
import { loadAppCredentialsFor, type GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { changedEnvironmentIds, readDesignFilePlanResult } from "@/lib/git/pr-loop/candidate";
import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { Job } from "@/lib/db/schema";
import { syncHostFor, type SyncHost } from "./host";
import { syncDeployStoredKey, syncPlanStoredKey } from "./keys";
import { reportSync } from "./report";
import {
	environmentNames,
	loadMergedPullRequest,
	type MergedPullRequest,
	pullRequestOfLastSync,
	reviewedPlansForHead,
	type SyncApprovalState,
	type SyncEnvironmentState,
	syncDesignFileMetadata,
	syncEnvironmentStates,
} from "./store";
import type { SyncEnvironmentLine, SyncRoute } from "./summary";

/** The collaborators of a refresh, replaceable in tests. */
export interface SyncRefreshDeps {
	pullRequestOfLastSync: (projectId: string) => Promise<string | null>;
	loadMergedPullRequest: (pullRequestId: string) => Promise<MergedPullRequest | null>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<SyncHost | null>;
	loopActor: (installedBy: string, orgId: string) => Promise<Actor | null>;
	syncDesignFileMetadata: typeof syncDesignFileMetadata;
	reviewedPlansForHead: typeof reviewedPlansForHead;
	syncEnvironmentStates: typeof syncEnvironmentStates;
	environmentNames: typeof environmentNames;
}

/** The production collaborators. */
export const defaultSyncRefreshDeps: SyncRefreshDeps = {
	pullRequestOfLastSync,
	loadMergedPullRequest,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => syncHostFor(app, repo),
	loopActor,
	syncDesignFileMetadata,
	reviewedPlansForHead,
	syncEnvironmentStates,
	environmentNames,
};

/** A job that has not ended. */
const RUNNING: ReadonlySet<Job["status"]> = new Set(["QUEUED", "CLAIMED", "PROCESSING"]);

/** The route an approval request puts an environment on, or null when there is none to read. */
function approvalRoute(approval: SyncApprovalState | null): SyncRoute | null {
	if (!approval) return null;
	switch (approval.status) {
		case "pending":
			return "awaiting_approval";
		case "approved":
		case "consumed":
			// Approved, and no DEPLOY under the merge's key: the deploy was refused, or someone deployed
			// it another way. Either way the console, not this check, has the rest.
			return "approved_not_queued";
		case "rejected":
			return "rejected";
		case "expired":
		case "superseded":
			return "approval_lapsed";
	}
}

/** Where one environment's deploy after a merge stands, from its jobs and approval. */
export function routeOfState(state: SyncEnvironmentState | undefined): SyncRoute {
	if (!state) return "not_queued";
	if (state.deploy) {
		if (state.deploy.status === "SUCCESS") return "deployed";
		if (!RUNNING.has(state.deploy.status)) return "deploy_failed";
		return state.approval?.decidedInConsole ? "deploying_approved" : "deploying";
	}
	if (state.plan) {
		if (RUNNING.has(state.plan.status)) return "planning";
		if (state.plan.status !== "SUCCESS") return "plan_failed";
		return approvalRoute(state.approval) ?? "not_queued";
	}
	return approvalRoute(state.approval) ?? "not_queued";
}

/**
 * Re-reads where each environment of pull request `pullRequestId`'s merge stands and sets the sync
 * check to say so. Changes nothing when the merge is not the project's last sync, the installation or
 * its installer is gone, or the sync wrote no environment.
 */
export async function refreshSyncCheck(
	pullRequestId: string,
	deps: SyncRefreshDeps = defaultSyncRefreshDeps,
): Promise<SyncEnvironmentLine[] | null> {
	const pr = await deps.loadMergedPullRequest(pullRequestId);
	if (!pr || !pr.installationActive || pr.lastSyncedSha !== pr.mergeSha) return null;
	const actor = await deps.loopActor(pr.installedBy, pr.orgId);
	if (!actor) return null;
	const result = readDesignFilePlanResult(
		await deps.syncDesignFileMetadata(pr.pullRequestId, pr.mergeSha, pr.project.projectId),
	);
	const environmentIds = result?.has_changes ? changedEnvironmentIds(result) : [];
	if (environmentIds.length === 0) return null;
	const app = await deps.loadApp(pr.registrationId);
	const host = app ? await deps.host(app, pr.repo) : null;
	if (!host) return null;

	const reviewed = await deps.reviewedPlansForHead(pr.pullRequestId, pr.headSha);
	const reviewedPlanJobIds = new Map<string, string>();
	for (const [environmentId, plan] of reviewed) {
		if (plan.planJobId) reviewedPlanJobIds.set(environmentId, plan.planJobId);
	}
	const states = await deps.syncEnvironmentStates({
		projectId: pr.project.projectId,
		actorUserId: actor.userId,
		mergeSha: pr.mergeSha,
		environmentIds,
		reviewedPlanJobIds,
	});
	const names = await deps.environmentNames(pr.project.projectId, environmentIds);
	const lines: SyncEnvironmentLine[] = environmentIds.map((environmentId) => ({
		name: names.get(environmentId) ?? "environment",
		route: routeOfState(states.get(environmentId)),
	}));
	await reportSync(host, pr, { outcome: "synced", environments: lines });
	return lines;
}

/** The fields of an ended job the refresh reads. */
export type SyncJobEndedFields = Pick<Job, "job_type" | "project_id" | "environment_id" | "idempotency_key">;

/** The key a sync's job of `jobType` carries for `mergeSha` in `environmentId`, or null for another type. */
function syncKeyFor(jobType: Job["job_type"], mergeSha: string, environmentId: string): string | null {
	if (jobType === "PLAN") return syncPlanStoredKey(mergeSha, environmentId);
	if (jobType === "DEPLOY") return syncDeployStoredKey(mergeSha, environmentId);
	return null;
}

/**
 * After a PLAN or DEPLOY ended with any status: when it is the fallback plan or the deploy of the
 * project's last synced merge (its key is that merge's key for the environment), refreshes the merge's
 * sync check. Every other job changes nothing. Answers whether it refreshed.
 */
export async function refreshSyncCheckAfterJob(
	job: SyncJobEndedFields,
	deps: SyncRefreshDeps = defaultSyncRefreshDeps,
): Promise<boolean> {
	if (job.job_type !== "PLAN" && job.job_type !== "DEPLOY") return false;
	if (!job.project_id || !job.environment_id || !job.idempotency_key) return false;
	const pullRequestId = await deps.pullRequestOfLastSync(job.project_id);
	if (!pullRequestId) return false;
	const pr = await deps.loadMergedPullRequest(pullRequestId);
	if (!pr || pr.project.projectId !== job.project_id) return false;
	if (job.idempotency_key !== syncKeyFor(job.job_type, pr.mergeSha, job.environment_id)) return false;
	return (await refreshSyncCheck(pullRequestId, deps)) !== null;
}
