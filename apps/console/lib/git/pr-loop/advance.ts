// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Moving a pull request's check forward when one of the loop's jobs ends (spec git-app-pr-loop.md
// §4.4, GIT-G5). Called by the job-status route, and — for a job that ends without reaching it (refused
// at claim, failed by the stale-job sweep, cancelled or expired while queued) — by the failure paths
// through advanceAfterLoopJobEnded (#8417).
//
//   DESIGN_FILE ended
//     → failed, or no plan posted        → check `failure` ("could not be planned")
//     → the file has problems            → check `failure`, with the count only
//     → no change                        → check `success`
//     → changes                          → one `git_pr_plans` row per changed existing environment
//                                          the project's `pr_plan_environments` setting selects (all of
//                                          them by default, #8483), each planned as a candidate PLAN
//                                          (planPullRequestCandidate); the check lists them as planning
//                                          and names the rest as skipped by the setting
//   a candidate PLAN ended               → when every row of the head has an answer, the check
//                                          completes: `success` when every changed environment planned
//                                          and verified, `failure` when one failed or did not verify,
//                                          `neutral` when one was not planned here.
//
// A job for a head the pull request has moved past, a closed pull request, a fork, a project no longer
// managed in git or an installation no longer active changes nothing: the newer head has its own check.
//
// What reaches GitHub is only what summary.ts renders from its allow-list.

import { getProjectAsFormData, planPullRequestCandidate } from "@/app/server/actions/projects";
import { runWithActor } from "@/lib/authz/actor-context";
import type { Actor } from "@/lib/authz/types";
import { designRevision } from "@/lib/canvas/design-revision";
import type { Job } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { type PlanCommentLine, updatePlanComment } from "@/lib/git/pr-comment/plan-comment";
import { parseSyncJobKey } from "@/lib/git/sync/keys";
import { log } from "@/lib/observability/log";
import {
	candidateForEnvironment,
	changedEnvironmentIds,
	changedEnvironments,
	type DesignFilePlanResult,
	newEnvironmentNames,
	readDesignFilePlanResult,
} from "./candidate";
import { designFileJobKey, parseDesignFileJobKey, parsePrPlanJobKey } from "./job-keys";
import { checkHostFor, reportCheck } from "./pull-request-event";
import type { PullRequestLoopHost } from "./github-host";
import { loopActor } from "./loop-actor";
import { skippedBySetting, splitByPlanSetting } from "./plan-environments";
import {
	createPlanRows,
	designFileJobFor,
	type HeadPlanRow,
	type LoopContext,
	loadLoopContext,
	planRowHead,
	planRowsForHead,
	recordCheckRun,
	setPlanRowStatus,
} from "./store";
import type { CheckEnvironmentLine, CheckSummaryInput } from "./summary";

/** The terminal statuses a runner reports. */
type TerminalStatus = "SUCCESS" | "FAILED" | "CANCELLED";

/** The collaborators of the advance functions, replaceable in tests. */
export interface AdvanceDeps {
	loadLoopContext: typeof loadLoopContext;
	planRowHead: typeof planRowHead;
	planRowsForHead: typeof planRowsForHead;
	createPlanRows: typeof createPlanRows;
	setPlanRowStatus: typeof setPlanRowStatus;
	recordCheckRun: typeof recordCheckRun;
	designFileJobFor: typeof designFileJobFor;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<PullRequestLoopHost | null>;
	loopActor: typeof loopActor;
	/** Queues the candidate PLAN of one row, as `actor`. */
	planCandidate: (actor: Actor, prPlanId: string) => ReturnType<typeof planPullRequestCandidate>;
	/** `designRevision()` of an environment's stored design, as `actor`; null when it cannot be read. */
	designRevisionOf: (actor: Actor, projectId: string, environmentId: string) => Promise<string | null>;
	/**
	 * Posts or edits the pull request's plan-summary comment once every row has answered (GIT-G11).
	 * `skipped` names the changed environments the project's setting does not plan on a pull request.
	 */
	planComment?: (ctx: LoopContext, lines: readonly PlanCommentLine[], skipped: readonly string[]) => Promise<void>;
}

/** The production collaborators. */
const defaultAdvanceDeps: AdvanceDeps = {
	loadLoopContext,
	planRowHead,
	planRowsForHead,
	createPlanRows,
	setPlanRowStatus,
	recordCheckRun,
	designFileJobFor,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => checkHostFor(app, repo),
	loopActor,
	planCandidate: (actor, prPlanId) => runWithActor(actor, () => planPullRequestCandidate(prPlanId)),
	async designRevisionOf(actor, projectId, environmentId) {
		try {
			const { formData } = await runWithActor(actor, () => getProjectAsFormData(projectId, environmentId));
			return designRevision(formData);
		} catch (err) {
			log.warn("[pr-loop] reading the design revision failed", { err, environmentId });
			return null;
		}
	},
	planComment: (ctx, lines, skipped) => updatePlanComment(ctx, lines, undefined, skipped),
};

/** The fields of an ended job the loop reads. */
export type LoopJobFields = Pick<Job, "job_type" | "idempotency_key"> & { execution_metadata: unknown };

/** The live context of a pull request head, with a host to report on it, or null when it is not live. */
async function liveHead(
	pullRequestId: string,
	headSha: string,
	deps: AdvanceDeps,
): Promise<{ ctx: LoopContext; project: NonNullable<LoopContext["project"]>; host: PullRequestLoopHost } | null> {
	const ctx = await deps.loadLoopContext(pullRequestId);
	if (!ctx || ctx.headSha !== headSha || ctx.state !== "open" || ctx.isFork || !ctx.installationActive) return null;
	if (!ctx.project) return null;
	const app = await deps.loadApp(ctx.registrationId);
	if (!app) return null;
	const host = await deps.host(app, ctx.repo);
	if (!host) return null;
	return { ctx, project: ctx.project, host };
}

/** Reports `input` on the head's check and records a newly created check id. */
async function report(
	live: { ctx: LoopContext; host: PullRequestLoopHost },
	input: CheckSummaryInput,
	deps: AdvanceDeps,
): Promise<void> {
	const { ctx, host } = live;
	const id = await reportCheck(host, ctx.repo, ctx.headSha, ctx.checkRunId, ctx.pullRequestId, input);
	if (id && id !== ctx.checkRunId) await deps.recordCheckRun(ctx.pullRequestId, ctx.headSha, id);
}

/** The verify verdicts the check may name. */
const VERDICTS = ["pass", "fail", "warn", "not_evaluable"] as const;

/** `verdict` when it is one the check may name. */
function knownVerdict(verdict: string | null): CheckEnvironmentLine["verdict"] {
	return VERDICTS.find((v) => v === verdict);
}

/** The check line of one plan row. */
function lineForRow(row: HeadPlanRow, result: DesignFilePlanResult | null): CheckEnvironmentLine {
	switch (row.status) {
		case "queued":
		case "running":
			return { name: row.environmentName, state: "planning" };
		case "failed":
			return { name: row.environmentName, state: "failed", failure: row.jobNotStarted ? "not_started" : "failed" };
		case "succeeded": {
			const verdict = knownVerdict(row.verdict);
			return {
				name: row.environmentName,
				state: "planned",
				...(verdict ? { verdict } : {}),
				...(row.planSha256 ? { digest: row.planSha256 } : {}),
			};
		}
		case "skipped":
		case "superseded": {
			const candidate = result ? candidateForEnvironment(result, row.environmentId) : null;
			const reason = row.status === "superseded" ? "superseded" : candidate && !candidate.ok ? candidate.reason : "refused";
			return { name: row.environmentName, state: "not_planned", reason };
		}
	}
}

/** Re-renders the head's check from its plan rows: `planning` while any is open, `done` once all answered. */
async function refreshCheck(
	live: { ctx: LoopContext; project: NonNullable<LoopContext["project"]>; host: PullRequestLoopHost },
	result: DesignFilePlanResult | null,
	deps: AdvanceDeps,
): Promise<void> {
	const rows = await deps.planRowsForHead(live.ctx.pullRequestId, live.ctx.headSha);
	const lines = rows.map((r) => ({ prPlanId: r.id, line: lineForRow(r, result) }));
	const environments = lines.map((l) => l.line);
	const open = rows.some((r) => r.status === "queued" || r.status === "running");
	// A changed environment with no row is one the project's setting left out (#8483): the loop makes
	// a row for exactly the environments it plans, so this reads the head's own answer back rather
	// than the setting, which may have changed since.
	const skipped = result
		? skippedBySetting(changedEnvironments(result), new Set(rows.map((r) => r.environmentId))).map((e) => e.name)
		: [];
	await report(
		live,
		{
			outcome: open ? "planning" : "done",
			...(result ? { counts: result.counts, new_environments: newEnvironmentNames(result) } : {}),
			environments,
			...(skipped.length > 0 ? { skipped_environments: skipped } : {}),
		},
		deps,
	);
	if (!open) await deps.planComment?.(live.ctx, lines, skipped);
}

/** The total number of problems a design plan lists. */
function problemCount(result: DesignFilePlanResult): number {
	return (result.plan.environments ?? []).reduce((n, e) => n + (e.problems ?? []).length, 0);
}

/**
 * Advances the loop after the DESIGN_FILE job keyed for a pull request head ended with `status`.
 * A job without a loop key changes nothing.
 */
export async function advanceAfterDesignFile(
	job: LoopJobFields,
	status: TerminalStatus,
	deps: AdvanceDeps = defaultAdvanceDeps,
): Promise<void> {
	if (job.job_type !== "DESIGN_FILE") return;
	const key = parseDesignFileJobKey(job.idempotency_key);
	if (!key) return;
	const live = await liveHead(key.pullRequestId, key.headSha, deps);
	if (!live) return;
	if (status !== "SUCCESS") {
		// The job itself did not succeed: say how it ended, read from its row — a job refused at claim or
		// cancelled while queued never started (#8417).
		const row = await deps.designFileJobFor(live.project.projectId, designFileJobKey(key.pullRequestId, key.headSha));
		const failure = row ? (row.startedAt === null ? "not_started" : "failed") : undefined;
		await report(live, { outcome: "design_failed", ...(failure ? { failure } : {}) }, deps);
		return;
	}
	const result = readDesignFilePlanResult(job.execution_metadata);
	if (!result) {
		await report(live, { outcome: "design_failed" }, deps);
		return;
	}
	if (result.refusal !== "") {
		await report(live, { outcome: "design_refused", problems: problemCount(result), counts: result.counts }, deps);
		return;
	}
	if (!result.has_changes) {
		await report(live, { outcome: "no_change" }, deps);
		return;
	}
	// Only the changed environments the project's setting selects are planned here; refreshCheck names
	// the others as skipped by the setting (#8483).
	const environmentIds = splitByPlanSetting(changedEnvironmentIds(result), live.project.prPlanEnvironmentIds).planned;
	if (environmentIds.length === 0) {
		await refreshCheck(live, result, deps);
		return;
	}
	const actor = await deps.loopActor(live.ctx.installedBy, live.project.orgId);
	if (!actor) {
		await report(live, { outcome: "no_actor" }, deps);
		return;
	}
	const file = await live.host.readFile({ repo: live.ctx.repo, path: live.project.designPath, ref: live.ctx.headSha });
	if (!file.ok || file.value === null) {
		await report(live, { outcome: "design_failed" }, deps);
		return;
	}
	const revisions = new Map<string, string>();
	for (const environmentId of environmentIds) {
		const revision = await deps.designRevisionOf(actor, live.project.projectId, environmentId);
		if (revision !== null) revisions.set(environmentId, revision);
	}
	const rows = await deps.createPlanRows(
		live.ctx.pullRequestId,
		live.ctx.headSha,
		file.value.blobSha,
		environmentIds,
		revisions,
	);
	for (const row of rows) {
		if (row.status !== "queued") continue;
		try {
			const planned = await deps.planCandidate(actor, row.id);
			if (!planned.queued) await deps.setPlanRowStatus(row.id, "skipped");
		} catch (err) {
			// A refusal (a gate, the quota, a write the candidate cannot make) is the plan's answer for
			// this environment. Its text stays in the log; the check says only that it was refused.
			log.warn("[pr-loop] queuing a candidate plan was refused", { err, prPlanId: row.id });
			await deps.setPlanRowStatus(row.id, "skipped");
		}
	}
	await refreshCheck(live, result, deps);
}

/**
 * Advances the loop after a pull request's candidate PLAN ended (its row already records how). A job
 * that is not one changes nothing.
 */
export async function advanceAfterPlan(job: LoopJobFields, deps: AdvanceDeps = defaultAdvanceDeps): Promise<void> {
	if (job.job_type !== "PLAN") return;
	const prPlanId = parsePrPlanJobKey(job.idempotency_key);
	if (!prPlanId) return;
	const head = await deps.planRowHead(prPlanId);
	if (!head) return;
	const live = await liveHead(head.pullRequestId, head.headSha, deps);
	if (!live) return;
	const designJob = await deps.designFileJobFor(live.project.projectId, designFileJobKey(head.pullRequestId, head.headSha));
	const result = designJob ? readDesignFilePlanResult(designJob.executionMetadata) : null;
	await refreshCheck(live, result, deps);
}

/**
 * Advances the loop after any of its jobs ended without succeeding or with a terminal status — the one
 * entry the failure paths call (lib/jobs/job-failed.ts, and the sweeps and cancels in job-ended.ts), so
 * a job that never reached the job-status route still moves its pull request's check (#8417). A
 * candidate PLAN refreshes the check from its rows; a DESIGN_FILE job completes it. Any other job changes
 * nothing.
 */
export async function advanceAfterLoopJobEnded(
	job: LoopJobFields,
	status: TerminalStatus,
	deps: AdvanceDeps = defaultAdvanceDeps,
): Promise<void> {
	if (job.job_type === "PLAN") await advanceAfterPlan(job, deps);
	else if (job.job_type === "DESIGN_FILE") {
		await advanceAfterDesignFile(job, status, deps);
		// The sync of a merge (GIT-G6) is a DESIGN_FILE job too: its "Alethia sync" check must leave
		// `in_progress` on these paths as well. Loaded only for a sync key, so no other job pays for it.
		if (parseSyncJobKey(job.idempotency_key)) {
			const { advanceAfterSyncDesignFile } = await import("@/lib/git/sync/sync");
			await advanceAfterSyncDesignFile(job, status);
		}
	}
}
