// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FIRST SYNC OF A UI → GIT SWITCH (spec git-app-pr-loop.md §4.3, G7; #8485).
//
//   switch started (lib/management-mode/switch.ts → the proposal, lib/git/pr-loop/proposal.ts)
//     → the project is still `ui`, with its target (repository, branch, path) recorded, and the App
//       opens `alethia/proposal-<project>` adding the exported file
//   that pull request closes (the `pull_request` handler, which sees no git-managed project there)
//     → handleSwitchPullRequestClosed records the row; when it MERGED, the merged file is planned
//       against the stored design by the same DESIGN_FILE job a git-managed project's sync queues
//       (sync.ts `queueSyncOfMerge`, the same `git-sync:` key)
//   that job ended (sync.ts `advanceAfterSyncDesignFile`, which hands a non-git project here)
//     → NO CHANGE: the project flips to `git` with `last_synced_sha` at the merge commit
//       (completeSwitchToGit, all or nothing, only while the target is still the one merged into)
//     → anything else: the project stays `ui`; the "Alethia sync" check on the merge commit says why
//
// It WRITES NO COMPONENT. A first sync that would change the design is exactly the case that does not
// flip, so there is never anything for it to write; the components stay what they were in `ui` mode.
//
// WHO: the loop's actor (the installation's installer), as for every other sync, and it must hold
// `edit` on the project, as the sync's writes require.

import { and, eq } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { projects } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { readDesignFilePlanResult } from "@/lib/git/pr-loop/candidate";
import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import { proposalBranch } from "@/lib/git/pr-loop/proposal";
import { type PullRequestFacts, upsertPullRequest } from "@/lib/git/pr-loop/store";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { completeSwitchToGit, type SwitchCompletion } from "@/lib/management-mode/switch-complete";
import { log } from "@/lib/observability/log";
import { syncHostFor, type SyncHost } from "./host";
import { reportSync } from "./report";
import { loadSwitchMerge, type MergedPullRequest, projectOfSyncJob } from "./store";
import type { SwitchRefusal } from "./summary";
import { switchRefusalOf } from "./switch-refusal";
import { defaultMergeSyncDeps, type MergeSyncDeps, queueSyncOfMerge, type SyncEnd, type SyncJobFields, type SyncQueueOutcome } from "./sync";

/** The collaborators of a switch's first sync, replaceable in tests. */
export interface SwitchSyncDeps extends Pick<MergeSyncDeps, "loopActor" | "enqueueSyncPlan" | "mayEdit"> {
	loadSwitchMerge: (pullRequestId: string, projectId: string) => Promise<MergedPullRequest | null>;
	projectOfSyncJob: (key: string) => Promise<string | null>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<SyncHost | null>;
	completeSwitchToGit: (actor: Actor, input: Parameters<typeof completeSwitchToGit>[1]) => Promise<SwitchCompletion>;
	/** The UI-managed project of `orgId` whose switch pull request is head branch `headRef` into `baseRef` of `repoRowId`. */
	findSwitchingProject: (input: { repoRowId: string; baseRef: string; headRef: string; orgId: string }) => Promise<string | null>;
	upsertPullRequest: (facts: PullRequestFacts) => Promise<{ id: string }>;
}

/**
 * The UI-managed project of `orgId` switching to `baseRef` of repository row `repoRowId` whose
 * proposal branch is `headRef`, or null. The branch names the project (`alethia/proposal-<id prefix>`),
 * so of two projects switching to one branch only the one that opened this pull request matches.
 */
async function findSwitchingProject(input: { repoRowId: string; baseRef: string; headRef: string; orgId: string }): Promise<string | null> {
	const rows = await getServiceDb()
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(
				eq(projects.management_mode, "ui"),
				eq(projects.design_repo_id, input.repoRowId),
				eq(projects.design_branch, input.baseRef),
				eq(projects.org_id, input.orgId),
			),
		);
	const matching = rows.filter((r) => proposalBranch(r.id) === input.headRef);
	// Two projects whose ids share the branch's prefix cannot be told apart: neither is switched.
	return matching.length === 1 ? matching[0].id : null;
}

/** The production collaborators. */
export const defaultSwitchSyncDeps: SwitchSyncDeps = {
	loopActor,
	enqueueSyncPlan: defaultMergeSyncDeps.enqueueSyncPlan,
	mayEdit: defaultMergeSyncDeps.mayEdit,
	loadSwitchMerge,
	projectOfSyncJob,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => syncHostFor(app, repo),
	completeSwitchToGit,
	findSwitchingProject,
	upsertPullRequest,
};

/** The live switch merge and a host to report on it, or null when it is not live. */
async function liveSwitch(
	pullRequestId: string,
	projectId: string,
	deps: SwitchSyncDeps,
): Promise<{ pr: MergedPullRequest; host: SyncHost | null } | null> {
	const pr = await deps.loadSwitchMerge(pullRequestId, projectId);
	if (!pr || !pr.installationActive) return null;
	const app = await deps.loadApp(pr.registrationId);
	const host = app ? await deps.host(app, pr.repo) : null;
	return { pr, host };
}

/**
 * Queues the first sync of switch pull request `pullRequestId` of project `projectId` (attempt
 * `attempt`; a retry passes ≥ 1). Nothing is queued when the switch is no longer live: cancelled, its
 * target moved, the installation gone.
 */
export async function startSwitchSync(
	pullRequestId: string,
	projectId: string,
	deps: SwitchSyncDeps = defaultSwitchSyncDeps,
	attempt = 0,
): Promise<SyncQueueOutcome> {
	const live = await liveSwitch(pullRequestId, projectId, deps);
	if (!live) return { kind: "not_queued", reason: "not_live" };
	return queueSyncOfMerge(live.pr, live.host, deps, attempt);
}

/**
 * The `pull_request` handler's hook for a closed pull request into a branch no git-managed project
 * reads: when it is the proposal of a project switching to that branch, records the row (`merged` or
 * `closed`) and, when it merged, starts the switch's first sync. Every other pull request changes
 * nothing.
 */
export async function handleSwitchPullRequestClosed(
	facts: PullRequestFacts,
	orgId: string,
	deps: SwitchSyncDeps = defaultSwitchSyncDeps,
): Promise<void> {
	if (facts.state === "open" || facts.isFork || !facts.headRef.startsWith("alethia/proposal-")) return;
	const projectId = await deps.findSwitchingProject({
		repoRowId: facts.repoRowId,
		baseRef: facts.baseRef,
		headRef: facts.headRef,
		orgId,
	});
	if (!projectId) return;
	const row = await deps.upsertPullRequest(facts);
	if (facts.state === "merged") await startSwitchSync(row.id, projectId, deps);
}

/**
 * The end of a switch's first sync: flips the project to git when the merged file planned no change,
 * and otherwise leaves it UI-managed with the reason on the merge commit's sync check. A job that is
 * not a live switch's (cancelled since, target moved, another merge) changes nothing.
 */
export async function advanceAfterSwitchSync(
	job: SyncJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	key: { pullRequestId: string; mergeSha: string },
	deps: SwitchSyncDeps = defaultSwitchSyncDeps,
): Promise<SyncEnd> {
	if (!job.idempotency_key) return { kind: "ignored" };
	const projectId = await deps.projectOfSyncJob(job.idempotency_key);
	if (!projectId) return { kind: "ignored" };
	const live = await liveSwitch(key.pullRequestId, projectId, deps);
	if (!live || live.pr.mergeSha !== key.mergeSha) return { kind: "ignored" };
	const { pr, host } = live;
	/** Reports the refusal and answers it; the project stays UI-managed. */
	const refuse = async (reason: SwitchRefusal): Promise<SyncEnd> => {
		if (host) await reportSync(host, pr, { outcome: "switch_refused", reason });
		return { kind: "switch_refused", reason };
	};

	const actor = await deps.loopActor(pr.installedBy, pr.orgId);
	if (!actor || !(await deps.mayEdit(actor, projectId))) return refuse("no_actor");
	const refusal = switchRefusalOf(status === "SUCCESS" ? readDesignFilePlanResult(job.execution_metadata) : null);
	if (refusal) return refuse(refusal);

	const completion = await deps.completeSwitchToGit(actor, {
		projectId,
		repoRowId: pr.repoRowId,
		branch: pr.project.designBranch,
		path: pr.project.designPath,
		mergeSha: pr.mergeSha,
	});
	if (completion !== "switched") {
		// Cancelled or re-targeted between the plan and now: the switch it planned for no longer exists.
		log.info("[git-sync] a switch's first sync ended after the switch moved; nothing flipped", { projectId });
		return { kind: "ignored" };
	}
	if (host) await reportSync(host, pr, { outcome: "switched" });
	return { kind: "switched" };
}
