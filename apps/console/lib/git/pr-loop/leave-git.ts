// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// LEAVING GIT MODE ENDS THE LOOP ON THE PROJECT'S OPEN PULL REQUESTS (spec git-app-pr-loop.md §4.3,
// G7; #8501).
//
// When a project switches git → ui (lib/management-mode/switch.ts `switchToUi`, after its write
// commits), every open pull request into the branch it read would otherwise keep an "Alethia plan"
// check that stays `in_progress` for ever, or reads as a live verdict on a design nobody reads any
// more. So, for each open, non-fork pull request of that repository and branch:
//
//   1. its candidate PLAN jobs, and the DESIGN_FILE job of its current head, that are still QUEUED are
//      cancelled through the one cancel path (lib/jobs/cancel.ts), as the switching owner — that path
//      settles the loop (#8417), which now finds no git-managed project and changes nothing. A job a
//      runner already holds is left to finish: its plan is read-only, and its end changes nothing for
//      the same reason;
//   2. its check on the current head completes `neutral` with the fixed words of the
//      `not_git_managed` outcome, through the loop's allow-list renderer (summary.ts) — a check that
//      already completed is rewritten too, so no verdict stays up;
//   3. its plan-summary comment, when it has one, says the same (lib/git/pr-comment/plan-comment.ts).
//
// Nothing happens while ANOTHER git-managed project still reads that repository and branch: the
// checks are then that project's (store.ts `findManagedProject`), and `loadLoopContext` names it.
// Repeating it is harmless: the same check is set to the same words and the same comment is edited.
// It never throws: the switch has committed, and a GitHub hiccup must not report it as failed.

import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { gitPrPlans, gitPullRequests, jobs } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { markPlanCommentNotManaged } from "@/lib/git/pr-comment/plan-comment";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { cancelJobAs } from "@/lib/jobs/cancel";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { log } from "@/lib/observability/log";
import type { PullRequestLoopHost } from "./github-host";
import { designFileJobKey } from "./job-keys";
import { checkHostFor, reportCheck } from "./pull-request-event";
import { type LoopContext, loadLoopContext } from "./store";

/** The design source a project read before it left git mode. */
export interface LeftGitSource {
	projectId: string;
	repoRowId: string;
	branch: string;
}

/** What leaving git mode did to the project's open pull requests. */
export interface LeftGitResult {
	/** Checks completed `neutral`. */
	checks: number;
	/** Plan-summary comments rewritten. */
	comments: number;
	/** Queued loop jobs cancelled. */
	cancelled: number;
}

/** The collaborators of {@link settleLoopOnLeavingGit}, replaceable in tests. */
export interface LeaveGitDeps {
	/** The open, non-fork pull request rows into `branch` of repository row `repoRowId`. */
	openPullRequests: (repoRowId: string, branch: string) => Promise<string[]>;
	loadLoopContext: typeof loadLoopContext;
	/** The still-QUEUED candidate PLAN and head DESIGN_FILE jobs of project `projectId` for these heads. */
	queuedLoopJobs: (projectId: string, heads: ReadonlyArray<{ pullRequestId: string; headSha: string }>) => Promise<string[]>;
	/** Cancels job `jobId` as `actor` through the one cancel path; true when it flipped. */
	cancelJob: (actor: Actor, projectId: string, jobId: string) => Promise<boolean>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<PullRequestLoopHost | null>;
	markComment: (ctx: LoopContext) => Promise<boolean>;
}

/** The open, non-fork pull request rows into `branch` of repository row `repoRowId`. */
async function openPullRequests(repoRowId: string, branch: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ id: gitPullRequests.id })
		.from(gitPullRequests)
		.where(
			and(
				eq(gitPullRequests.repo_id, repoRowId),
				eq(gitPullRequests.base_ref, branch),
				eq(gitPullRequests.state, "open"),
				eq(gitPullRequests.is_fork, false),
			),
		);
	return rows.map((r) => r.id);
}

/**
 * The QUEUED loop jobs of project `projectId` for `heads`: each head's candidate PLANs (through their
 * `git_pr_plans` rows) and its DESIGN_FILE job (by its key).
 */
async function queuedLoopJobs(
	projectId: string,
	heads: ReadonlyArray<{ pullRequestId: string; headSha: string }>,
): Promise<string[]> {
	if (heads.length === 0) return [];
	const db = getServiceDb();
	const plans = await db
		.select({ id: jobs.id, pullRequestId: gitPrPlans.pull_request_id, headSha: gitPrPlans.head_sha })
		.from(gitPrPlans)
		.innerJoin(jobs, eq(jobs.id, gitPrPlans.plan_job_id))
		.where(
			and(
				inArray(
					gitPrPlans.pull_request_id,
					heads.map((h) => h.pullRequestId),
				),
				eq(jobs.project_id, projectId),
				eq(jobs.job_type, "PLAN"),
				eq(jobs.status, "QUEUED"),
			),
		);
	const current = new Set(heads.map((h) => `${h.pullRequestId}:${h.headSha}`));
	const designFiles = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				eq(jobs.job_type, "DESIGN_FILE"),
				eq(jobs.status, "QUEUED"),
				inArray(
					jobs.idempotency_key,
					heads.map((h) => designFileJobKey(h.pullRequestId, h.headSha)),
				),
			),
		);
	// Plans of an older head were superseded already; only the current head's are this switch's to end.
	return [...plans.filter((p) => current.has(`${p.pullRequestId}:${p.headSha}`)).map((p) => p.id), ...designFiles.map((d) => d.id)];
}

/** Cancels job `jobId` of project `projectId` as `actor` (the switching owner), through lib/jobs/cancel.ts. */
async function cancelJob(actor: Actor, projectId: string, jobId: string): Promise<boolean> {
	const where = and(eq(jobs.org_id, actor.orgId), eq(jobs.project_id, projectId), await jobVisibleTo(actor));
	if (!where) return false;
	const outcome = await cancelJobAs(actor, jobId, where, (work) => withActorScope(actor, work), "Cancelled: the project left git mode");
	return outcome.kind === "cancelled";
}

/** The production collaborators. */
const defaultDeps: LeaveGitDeps = {
	openPullRequests,
	loadLoopContext,
	queuedLoopJobs,
	cancelJob,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => checkHostFor(app, repo),
	markComment: (ctx) => markPlanCommentNotManaged(ctx),
};

/**
 * Ends the pull-request loop on the open pull requests of the design source `source` that project
 * `source.projectId` read before `actor` switched it git → ui (see the header). Call it after the
 * switch commits. Never throws.
 */
export async function settleLoopOnLeavingGit(
	actor: Actor,
	source: LeftGitSource,
	deps: LeaveGitDeps = defaultDeps,
): Promise<LeftGitResult> {
	const result: LeftGitResult = { checks: 0, comments: 0, cancelled: 0 };
	try {
		const contexts: LoopContext[] = [];
		for (const id of await deps.openPullRequests(source.repoRowId, source.branch)) {
			const ctx = await deps.loadLoopContext(id);
			// Re-checked from the row: still open, ours, and no other git-managed project reads its branch.
			if (!ctx || ctx.state !== "open" || ctx.isFork || ctx.project !== null || ctx.orgId !== actor.orgId) continue;
			contexts.push(ctx);
		}
		if (contexts.length === 0) return result;

		const jobIds = await deps.queuedLoopJobs(
			source.projectId,
			contexts.map((c) => ({ pullRequestId: c.pullRequestId, headSha: c.headSha })),
		);
		for (const jobId of jobIds) {
			try {
				if (await deps.cancelJob(actor, source.projectId, jobId)) result.cancelled += 1;
			} catch (err) {
				// Refused or failed: the job runs, and its end changes nothing for a project not in git.
				log.warn("[pr-loop] cancelling a loop job on leaving git mode failed", { err, jobId });
			}
		}

		const hosts = new Map<string, PullRequestLoopHost | null>();
		for (const ctx of contexts) {
			if (!ctx.installationActive) continue;
			if (ctx.checkRunId) {
				const hostKey = `${ctx.registrationId ?? ""}:${ctx.repo.repositoryId}`;
				if (!hosts.has(hostKey)) {
					const app = await deps.loadApp(ctx.registrationId);
					hosts.set(hostKey, app ? await deps.host(app, ctx.repo) : null);
				}
				const host = hosts.get(hostKey);
				if (host) {
					const id = await reportCheck(host, ctx.repo, ctx.headSha, ctx.checkRunId, ctx.pullRequestId, {
						outcome: "not_git_managed",
					});
					if (id) result.checks += 1;
				}
			}
			if (await deps.markComment(ctx)) result.comments += 1;
		}
	} catch (err) {
		log.error("[pr-loop] ending the loop on leaving git mode failed", { err, projectId: source.projectId });
	}
	return result;
}
