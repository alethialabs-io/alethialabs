// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A loop job that ended WITHOUT the job-status route (#8417).
//
// The "Alethia plan" check completes when its jobs report back. A job can also end where no runner
// reports anything, and each of those paths must still move the check, or it stays `in_progress` for
// ever:
//
//   - refused at claim (lib/jobs/job-failed.ts `recordJobFailed`, called by the claim route) — that
//     helper has the job row in hand and calls advanceAfterLoopJobEnded directly;
//   - failed by the stale-job sweep (lib/jobs/recovery.ts) — the runner died and the cap was reached;
//   - cancelled while still queued (lib/jobs/cancel.ts) — no runner holds it, so none posts CANCELLED;
//   - cancelled because no runner claimed it in time (lib/reconcile/converge.ts).
//
// Those three have only the job id, so this reads the row, records a candidate PLAN's outcome on its
// `git_pr_plans` row (as recordJobFailed and the status route do) and advances the loop.

import { log } from "@/lib/observability/log";
import { advanceAfterLoopJobEnded } from "./advance";
import { isPullRequestPlanJob, recordPullRequestPlanOutcome } from "./plan-outcome";
import { loopJobById } from "./store";

/** The collaborators of {@link settleLoopJobById}, replaceable in tests. */
export interface SettleDeps {
	loopJobById: typeof loopJobById;
	recordPullRequestPlanOutcome: typeof recordPullRequestPlanOutcome;
	advance: typeof advanceAfterLoopJobEnded;
}

const defaultSettleDeps: SettleDeps = {
	loopJobById,
	recordPullRequestPlanOutcome,
	advance: advanceAfterLoopJobEnded,
};

/**
 * Settles job `jobId`, which ended `status` without reaching the job-status route, when it is one of the
 * pull-request loop's: a candidate PLAN's row records the outcome, then the check advances. Returns
 * whether the job is a pull request's candidate PLAN — whose end must NOT move its environment, so the
 * caller skips that. Never throws: a failure is logged, and the caller's own work goes on.
 */
export async function settleLoopJobById(
	jobId: string,
	status: "FAILED" | "CANCELLED",
	deps: SettleDeps = defaultSettleDeps,
): Promise<{ pullRequestPlan: boolean }> {
	try {
		const job = await deps.loopJobById(jobId);
		if (!job || (job.job_type !== "PLAN" && job.job_type !== "DESIGN_FILE")) return { pullRequestPlan: false };
		const pullRequestPlan = isPullRequestPlanJob(job);
		if (job.job_type === "PLAN" && !pullRequestPlan) return { pullRequestPlan: false };
		try {
			if (pullRequestPlan) await deps.recordPullRequestPlanOutcome(jobId, job, status, null);
			await deps.advance(job, status);
		} catch (err) {
			log.error("[pr-loop] settling a loop job that ended off the status route failed", { err, jobId });
		}
		return { pullRequestPlan };
	} catch (err) {
		log.error("[pr-loop] reading a job to settle failed", { err, jobId });
		return { pullRequestPlan: false };
	}
}
