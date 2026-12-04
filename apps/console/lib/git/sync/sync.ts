// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// MERGE → SYNC → APPROVAL → APPLY (spec git-app-pr-loop.md §4.4, §4.6, GIT-G6).
//
//   pull_request closed + merged into the design branch of a git-managed project
//     → startMergeSync: the merged `alethia.yaml` (at the merge commit) is planned against the
//       stored design by a DESIGN_FILE job, keyed by the merge commit; the "Alethia sync" check on
//       the merge commit goes in progress.
//   that DESIGN_FILE job ended
//     → advanceAfterSyncDesignFile: the writes `alethia apply` would make are committed as the ONE
//       writer (writes.ts, gate writer `sync`) with `last_synced_sha`, all or nothing; then each
//       changed environment goes down the road the §4.6 conditions decide (deploy.ts): the merge as
//       its approval and a plan-bound DEPLOY, or a console approval request. The check says which.
//
// IDEMPOTENT PER MERGE COMMIT, three times over: the job key admits one DESIGN_FILE job per merge
// commit (and one per retry attempt of it, retry.ts), `last_synced_sha` admits one commit of its
// writes, and the approval keys admit one PLAN and one DEPLOY per (merge commit, environment).
//
// WHO: the loop's actor (the installation's installer, `cli_session`), re-resolved on every use, as
// the pull-request loop acts (lib/git/pr-loop/loop-actor.ts). The merger is never the actor; the
// merger is only ever the DECIDER of an approval, under the conditions.

import { getProjectAsFormData, planProject, provisionProject } from "@/app/server/actions/projects";
import { getPdp } from "@/lib/authz";
import { runWithActor } from "@/lib/authz/actor-context";
import type { Actor } from "@/lib/authz/types";
import { readAgentPolicy } from "@/lib/approvals/context";
import { designRevision } from "@/lib/canvas/design-revision";
import { getServiceDb } from "@/lib/db";
import type { Job } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import {
	type CandidateRefusal,
	candidateForEnvironment,
	changedEnvironmentIds,
	newEnvironmentNames,
	readDesignFilePlanResult,
} from "@/lib/git/pr-loop/candidate";
import { insertDesignFileJob, valuesFilePaths, valuesFileRepoPath } from "@/lib/git/pr-loop/design-file-job";
import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { buildDesignFileSnapshot } from "@/lib/jobs/design-file-snapshot";
import { log } from "@/lib/observability/log";
import { requestMergeApproval, voidMergeApproval } from "./approval";
import { isBotLogin } from "./conditions";
import {
	advanceAfterSyncPlan,
	routeEnvironmentDeploy,
	type SyncDeployDeps,
	type SyncedEnvironment,
	type SyncPlanJobFields,
} from "./deploy";
import { syncHostFor, type SyncHost } from "./host";
import { parseSyncJobKey, syncJobKey } from "./keys";
import { refreshSyncCheckAfterJob } from "./refresh";
import { recordSyncReport } from "./recorded";
import { reportSync } from "./report";
import {
	environmentNames,
	linkedAlethiaUser,
	loadMergedPullRequest,
	type MergedPullRequest,
	pullRequestOfLastSync,
	reviewedPlansForHead,
} from "./store";
import type { SwitchRefusal, SyncCheckInput, SyncEnvironmentLine, SyncFailure } from "./summary";
import { commitSync, type SyncCommitInput, type SyncCommitOutcome, type SyncEnvironmentWrites } from "./writes";

/** The collaborators of the sync, replaceable in tests. */
export interface MergeSyncDeps extends SyncDeployDeps {
	loadMergedPullRequest: (pullRequestId: string) => Promise<MergedPullRequest | null>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<SyncHost | null>;
	loopActor: (installedBy: string, orgId: string) => Promise<Actor | null>;
	/** Queues the DESIGN_FILE plan of the merged file as `actor`, keyed `key`; null when the actor cannot view the project. */
	enqueueSyncPlan: (
		actor: Actor,
		input: { projectId: string; key: string; content: string; valuesFiles: Record<string, string> },
	) => Promise<{ jobId: string; created: boolean } | null>;
	commitSync: (actor: Actor, input: SyncCommitInput) => Promise<SyncCommitOutcome>;
	/** `designRevision()` of an environment's stored design, as `actor`; null when it cannot be read. */
	designRevisionOf: (actor: Actor, projectId: string, environmentId: string) => Promise<string | null>;
	reviewedPlansForHead: typeof reviewedPlansForHead;
	linkedAlethiaUser: typeof linkedAlethiaUser;
	environmentNames: typeof environmentNames;
	/** True when the loop's `actor` may edit project `projectId`: what the CLI's component writes ask. */
	mayEdit: (actor: Actor, projectId: string) => Promise<boolean>;
	/** True when Alethia user `userId` may deploy project `projectId` in `orgId` today. */
	mayDeploy: (userId: string, orgId: string, projectId: string) => Promise<boolean>;
	approvalTtlMinutes: (orgId: string) => Promise<number>;
	now: () => Date;
}

/** The production collaborators. */
export const defaultMergeSyncDeps: MergeSyncDeps = {
	loadMergedPullRequest,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => syncHostFor(app, repo),
	loopActor,
	async enqueueSyncPlan(actor, input) {
		const snapshot = await buildDesignFileSnapshot(actor, input.projectId, {
			mode: "plan",
			candidate: { content: input.content, values_files: input.valuesFiles },
		});
		if (!snapshot) return null;
		return insertDesignFileJob(actor, input.projectId, { ...snapshot }, input.key);
	},
	commitSync,
	async designRevisionOf(actor, projectId, environmentId) {
		try {
			const { formData } = await runWithActor(actor, () => getProjectAsFormData(projectId, environmentId));
			return designRevision(formData);
		} catch (err) {
			log.warn("[git-sync] reading the design revision failed", { err, environmentId });
			return null;
		}
	},
	reviewedPlansForHead,
	linkedAlethiaUser,
	environmentNames,
	async mayEdit(actor, projectId) {
		const decision = await getPdp().can(actor, "edit", { type: "project", id: projectId });
		return decision.allowed;
	},
	async mayDeploy(userId, orgId, projectId) {
		const actor = await loopActor(userId, orgId);
		if (!actor) return false;
		const decision = await getPdp().can(actor, "deploy", { type: "project", id: projectId });
		return decision.allowed;
	},
	approvalTtlMinutes: async (orgId) => (await readAgentPolicy(getServiceDb(), orgId)).approvalTtlMinutes,
	now: () => new Date(),
	requestMergeApproval,
	voidMergeApproval,
	async provision(actor, input) {
		await runWithActor(actor, () =>
			provisionProject(input.projectId, input.planJobId, null, input.environmentId, input.key, input.approvalId),
		);
	},
	async planSyncedDesign(actor, input) {
		await runWithActor(actor, () => planProject(input.projectId, null, input.environmentId, input.key));
	},
};

/** The live merged pull request, its host and the loop's actor; null when any is gone. */
async function liveMerge(
	pullRequestId: string,
	deps: MergeSyncDeps,
): Promise<{ pr: MergedPullRequest; host: SyncHost | null } | null> {
	const pr = await deps.loadMergedPullRequest(pullRequestId);
	if (!pr || !pr.installationActive) return null;
	const app = await deps.loadApp(pr.registrationId);
	const host = app ? await deps.host(app, pr.repo) : null;
	return { pr, host };
}

/**
 * What queueing a sync came to: a DESIGN_FILE job (`created` false when the key already held one), or
 * the reason none was queued. Only the retry (retry.ts) reads it; the merge path only needs it done.
 */
export type SyncQueueOutcome =
	| { kind: "queued"; jobId: string; created: boolean }
	| { kind: "not_queued"; reason: "not_live" | "already_synced" | "no_host" | "no_actor" | "file_removed" };

/**
 * Starts the sync of pull request row `pullRequestId`'s merge (called by the `pull_request` handler
 * once it recorded the row `merged`, and by a retry with `attempt` ≥ 1). A pull request that is not
 * merged, a project already synced to this merge commit, and a redelivery of a merge already queued
 * change nothing. Throws only when the delivery should be recorded `failed` so GitHub redelivers it:
 * reading the merged file failed.
 */
export async function startMergeSync(
	pullRequestId: string,
	deps: MergeSyncDeps = defaultMergeSyncDeps,
	attempt = 0,
): Promise<SyncQueueOutcome> {
	const live = await liveMerge(pullRequestId, deps);
	if (!live) return { kind: "not_queued", reason: "not_live" };
	if (live.pr.lastSyncedSha === live.pr.mergeSha) return { kind: "not_queued", reason: "already_synced" };
	return queueSyncOfMerge(live.pr, live.host, deps, attempt);
}

/**
 * Reads the merged file (and its values files) at the merge commit and queues the DESIGN_FILE plan of
 * it against the stored design, keyed by the merge commit and `attempt`. The one queueing path of a
 * git-managed project's sync and of a switch's first sync (switch.ts), so both plan exactly the same
 * way. Opens the sync check only for a NEW job.
 */
export async function queueSyncOfMerge(
	pr: MergedPullRequest,
	host: SyncHost | null,
	deps: Pick<MergeSyncDeps, "loopActor" | "enqueueSyncPlan">,
	attempt = 0,
): Promise<SyncQueueOutcome> {
	if (!host) {
		log.warn("[git-sync] no GitHub host for a merged pull request; it is not synced", { pullRequestId: pr.pullRequestId });
		return { kind: "not_queued", reason: "no_host" };
	}
	const actor = await deps.loopActor(pr.installedBy, pr.orgId);
	if (!actor) {
		await reportSync(host, pr, { outcome: "failed", reason: "no_actor" });
		return { kind: "not_queued", reason: "no_actor" };
	}
	const file = await host.readFile({ repo: pr.repo, path: pr.project.designPath, ref: pr.mergeSha });
	if (!file.ok) throw new Error(`reading the merged design file failed: ${file.reason}`);
	if (file.value === null) {
		await reportSync(host, pr, { outcome: "file_removed" });
		return { kind: "not_queued", reason: "file_removed" };
	}
	const valuesFiles: Record<string, string> = {};
	for (const relative of valuesFilePaths(file.value.content) ?? []) {
		const path = valuesFileRepoPath(pr.project.designPath, relative);
		if (path === null) continue; // the job refuses a path outside the repository by name
		const values = await host.readFile({ repo: pr.repo, path, ref: pr.mergeSha });
		if (!values.ok) throw new Error(`reading a merged values file failed: ${values.reason}`);
		if (values.value) valuesFiles[relative] = values.value.content;
	}
	const queued = await deps.enqueueSyncPlan(actor, {
		projectId: pr.project.projectId,
		key: syncJobKey(pr.pullRequestId, pr.mergeSha, attempt),
		content: file.value.content,
		valuesFiles,
	});
	if (!queued) {
		await reportSync(host, pr, { outcome: "failed", reason: "no_actor" });
		return { kind: "not_queued", reason: "no_actor" };
	}
	// Only a NEW job opens the check: a redelivered merge must not move a finished check back.
	if (queued.created) await reportSync(host, pr, { outcome: "syncing" });
	return { kind: "queued", jobId: queued.jobId, created: queued.created };
}

/** The sync failure a candidate refusal is reported as. */
function failureFor(reason: CandidateRefusal): SyncFailure {
	switch (reason) {
		case "new_environment":
			return "new_environment";
		case "environment_changes":
			return "environment_changes";
		case "addon_changes":
			return "addon_changes";
		case "problems":
			return "design_refused";
		case "not_in_file":
			return "design_failed";
	}
}

/** The fields of an ended job the sync reads. */
export type SyncJobFields = Pick<Job, "job_type" | "idempotency_key"> & { execution_metadata: unknown };

/** What one sync's end came to, for the caller's log and the tests. */
export type SyncEnd =
	| { kind: "ignored" }
	| { kind: "failed"; reason: SyncFailure }
	| { kind: "already_synced" }
	| { kind: "superseded" }
	| { kind: "no_change" }
	| { kind: "synced"; environments: SyncEnvironmentLine[] }
	| { kind: "switched" }
	| { kind: "switch_refused"; reason: SwitchRefusal };

/**
 * Advances the sync after its DESIGN_FILE job ended with `status`: commits the merged design and
 * routes each changed environment's deploy. A job without a sync key changes nothing.
 */
export async function advanceAfterSyncDesignFile(
	job: SyncJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: MergeSyncDeps = defaultMergeSyncDeps,
): Promise<SyncEnd> {
	if (job.job_type !== "DESIGN_FILE") return { kind: "ignored" };
	const key = parseSyncJobKey(job.idempotency_key);
	if (!key) return { kind: "ignored" };
	const live = await liveMerge(key.pullRequestId, deps);
	if (!live) {
		// Not a git-managed project's merge: it may be the first sync of a ui → git switch (#8485).
		// Loaded only then, so no other job end pays for it.
		const { advanceAfterSwitchSync } = await import("./switch");
		return advanceAfterSwitchSync(job, status, key);
	}
	if (live.pr.mergeSha !== key.mergeSha) return { kind: "ignored" };
	const { pr, host } = live;
	/** Reports `input` when a host is available; the sync itself never waits on GitHub. */
	const report = async (input: SyncCheckInput): Promise<void> => {
		if (host) await reportSync(host, pr, input);
		// No host, no check: the board still learns what the sync came to (recorded.ts).
		else await recordSyncReport({ pullRequestId: pr.pullRequestId, mergeSha: pr.mergeSha, projectId: pr.project.projectId }, input, null);
	};
	/** Reports and answers a failure. */
	const fail = async (reason: SyncFailure): Promise<SyncEnd> => {
		await report({ outcome: "failed", reason });
		return { kind: "failed", reason };
	};

	const actor = await deps.loopActor(pr.installedBy, pr.orgId);
	// The writes are the CLI's component writes, so the actor needs what those routes ask: `edit`.
	if (!actor || !(await deps.mayEdit(actor, pr.project.projectId))) return fail("no_actor");
	const result = status === "SUCCESS" ? readDesignFilePlanResult(job.execution_metadata) : null;
	if (!result) return fail("design_failed");
	if (result.refusal !== "") return fail("design_refused");
	if (newEnvironmentNames(result).length > 0) return fail("new_environment");

	// Every changed environment must be expressible as component writes, or nothing is written.
	const environmentIds = result.has_changes ? changedEnvironmentIds(result) : [];
	const environments: SyncEnvironmentWrites[] = [];
	for (const environmentId of environmentIds) {
		const candidate = candidateForEnvironment(result, environmentId);
		if (!candidate.ok) return fail(failureFor(candidate.reason));
		environments.push({ environmentId, writes: candidate.writes });
	}

	// What the design was before this sync wrote it: the "design has not moved since the plan" fact.
	const revisionsBefore = new Map<string, string | null>();
	for (const { environmentId } of environments) {
		revisionsBefore.set(environmentId, await deps.designRevisionOf(actor, pr.project.projectId, environmentId));
	}

	let outcome: SyncCommitOutcome;
	try {
		outcome = await deps.commitSync(actor, {
			projectId: pr.project.projectId,
			repoRowId: pr.repoRowId,
			mergeSha: pr.mergeSha,
			mergedAt: pr.mergedAt,
			environments,
		});
	} catch (err) {
		// A refused write (a field, a cloud account, a name the update cannot find, the gate). Its text
		// stays in the log; the check says only that a write was refused.
		log.warn("[git-sync] committing the merged design was refused", { err, pullRequestId: pr.pullRequestId });
		return fail("write_refused");
	}
	if (outcome === "already_synced") return { kind: "already_synced" };
	if (outcome === "superseded") {
		await report({ outcome: "superseded" });
		return { kind: "superseded" };
	}
	if (environments.length === 0) {
		await report({ outcome: "no_change" });
		return { kind: "no_change" };
	}

	const lines = await routeDeploys(actor, pr, host, environments.map((e) => e.environmentId), revisionsBefore, deps);
	await report({ outcome: "synced", environments: lines });
	return { kind: "synced", environments: lines };
}

/** Evaluates the §4.6 conditions for each synced environment and sends it down its road. */
async function routeDeploys(
	actor: Actor,
	pr: MergedPullRequest,
	host: SyncHost | null,
	environmentIds: readonly string[],
	revisionsBefore: ReadonlyMap<string, string | null>,
	deps: MergeSyncDeps,
): Promise<SyncEnvironmentLine[]> {
	const plans = await deps.reviewedPlansForHead(pr.pullRequestId, pr.headSha);
	const headCheckPassed = plans.size > 0 && [...plans.values()].every((p) => p.status === "succeeded");
	// Read through the host, never assumed: a host that cannot answer fails both facts closed.
	const merged = host ? await host.readFile({ repo: pr.repo, path: pr.project.designPath, ref: pr.mergeSha }) : null;
	const mergedBlobSha = merged?.ok && merged.value ? merged.value.blobSha : "";
	const protection = host
		? await host.getBranchProtection({ repo: pr.repo, branch: pr.project.designBranch })
		: null;
	const branchProtection = protection?.ok ? protection.value.state : "unknown";
	const mergerUserId = await deps.linkedAlethiaUser(pr.mergedById);
	const merger = {
		isBot: isBotLogin(pr.mergedByLogin),
		userId: mergerUserId,
		mayDeploy: mergerUserId ? await deps.mayDeploy(mergerUserId, pr.orgId, pr.project.projectId) : false,
	};
	const approvalTtlMinutes = await deps.approvalTtlMinutes(pr.orgId);
	const names = await deps.environmentNames(pr.project.projectId, environmentIds);
	const now = deps.now();

	const lines: SyncEnvironmentLine[] = [];
	for (const environmentId of environmentIds) {
		const env: SyncedEnvironment = {
			environmentId,
			name: names.get(environmentId) ?? "environment",
			conditions: {
				plan: plans.get(environmentId) ?? null,
				headCheckPassed,
				mergedBlobSha,
				revisionBeforeSync: revisionsBefore.get(environmentId) ?? null,
				approvalTtlMinutes,
				now,
				branchProtection,
				merger,
			},
		};
		lines.push(await routeEnvironmentDeploy(actor, pr, env, deps));
	}
	return lines;
}

/**
 * The job-status route's hook for an ended PLAN: requests the console approval of a plan the sync
 * queued (deploy.ts, `advanceAfterSyncPlan`), then moves the merge's sync check to say where that
 * environment now stands (refresh.ts). Any other plan changes nothing. A FAILED plan reaches the check
 * through `recordJobFailed` (lib/jobs/job-failed.ts) instead, which calls `refreshSyncCheckAfterJob`.
 */
export async function advanceSyncAfterPlan(
	job: SyncPlanJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
): Promise<void> {
	await advanceAfterSyncPlan(job, status, {
		pullRequestOfLastSync,
		loadMergedPullRequest,
		loopActor,
		requestMergeApproval,
	});
	await refreshSyncCheckAfterJob(job);
}
