// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A pull request's PLAN job ending (spec git-app-pr-loop.md §4.4, §4.6, GIT-G5).
//
// A candidate PLAN is not the environment's plan. It plans a design that is not stored — the design a
// merge would produce — so none of an environment plan's side effects apply to it: it does not move
// the environment's status (a pull request opened against production must not turn it DRAFT, and a
// failed one must not turn it FAILED), it does not record the environment's cost, and it backs no
// promotion. The job-status route and `recordJobFailed` ask {@link isPullRequestPlanJob} and skip those
// for it; what such a job's end DOES do is {@link recordPullRequestPlanOutcome}.

import { and, eq, inArray } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { type Job, gitPrPlans } from "@/lib/db/schema";
import { parsePrPlanJobKey } from "./job-keys";

/** The columns of a job {@link isPullRequestPlanJob} reads. */
export type PullRequestPlanJobFields = Pick<Job, "job_type" | "idempotency_key">;

/** True when `job` is the PLAN of a pull request's candidate design, not of the environment's own. */
export function isPullRequestPlanJob(job: PullRequestPlanJobFields): boolean {
	return job.job_type === "PLAN" && parsePrPlanJobKey(job.idempotency_key) !== null;
}

/** The terminal job statuses, and what each makes of the plan row. */
const OUTCOME = {
	SUCCESS: "succeeded",
	FAILED: "failed",
	CANCELLED: "failed",
} as const;

/**
 * Records how the candidate PLAN job `jobId` ended on its `git_pr_plans` row: `succeeded` with the
 * plan digest, or `failed`. Only a row still `queued` or `running` and still pointing at THIS job moves,
 * so a late callback cannot rewrite a superseded row or one re-planned by a newer job. A job that is
 * not a pull request's plan changes nothing. Returns whether a row moved.
 */
export async function recordPullRequestPlanOutcome(
	jobId: string,
	job: PullRequestPlanJobFields,
	status: keyof typeof OUTCOME,
	planSha256: string | null,
): Promise<boolean> {
	if (!isPullRequestPlanJob(job)) return false;
	const prPlanId = parsePrPlanJobKey(job.idempotency_key);
	if (prPlanId === null) return false;
	const outcome = OUTCOME[status];
	const moved = await getServiceDb()
		.update(gitPrPlans)
		.set({
			status: outcome,
			plan_sha256: outcome === "succeeded" ? planSha256 : null,
			updated_at: new Date(),
		})
		.where(
			and(
				eq(gitPrPlans.id, prPlanId),
				eq(gitPrPlans.plan_job_id, jobId),
				inArray(gitPrPlans.status, ["queued", "running"]),
			),
		)
		.returning({ id: gitPrPlans.id });
	return moved.length > 0;
}
