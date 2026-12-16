// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTLING A PROMOTION WHEN ITS JOB ENDS WITHOUT SUCCESS (#9492) — one hook for every path that ends a
// PLAN or DEPLOY job, so a promotion never outlives the job it was waiting on.
//
// A promotion waits on a job twice: its PLAN (PENDING_PLAN) and, once the gates pass, its DEPLOY
// (DEPLOYING). While it waits it holds its target's one-active-per-target slot
// (`env_promotions_one_active_per_target`). Before this module only a FAILED job reported by a runner
// or refused at claim reached the promotion; a job a person cancelled, one its runner reported
// CANCELLED, and one the stale-job sweep failed terminally left the promotion in flight — shown as
// planning or deploying, and refusing every new promotion into that environment as "already in
// progress" — until a person cancelled the promotion too. No reconciler reads promotions.
//
// The callers, each after the job's own status write has landed:
//   * lib/jobs/job-failed.ts `recordJobFailed` — a runner's FAILED report and the claim refusals;
//   * lib/jobs/recovery.ts `recoverStaleJobs` — a job recover_stale_jobs failed terminally;
//   * lib/jobs/cancel.ts `cancelJobAs` — a person's cancel (console and CLI);
//   * the job-status route — a runner's CANCELLED report.
//
// The move is an event of the promotion machine (lib/state-machines/promotion.ts) through
// `transitionPromotion`, so it lands only on a promotion still in flight: one that already succeeded,
// was cancelled or was blocked keeps its ending, and a second caller for the same job (a person's
// cancel, then the runner's CANCELLED report) is a no-op.
//
// Keep this module free of lib/auth and lib/authz/guard: the runner-callback routes import it.

import { and, eq, or } from "drizzle-orm";
import { type Db, getServiceDb } from "@/lib/db";
import { environmentPromotions, jobs } from "@/lib/db/schema";
import { transitionPromotion } from "@/lib/promotions/transition";

/** How a promotion's job ended without success. */
export type PromotionJobOutcome = "FAILED" | "CANCELLED";

/** The message each outcome leaves on the promotion. */
const OUTCOME_MESSAGE: Readonly<Record<PromotionJobOutcome, string>> = {
	FAILED: "The promotion's job failed",
	CANCELLED: "The promotion's job was cancelled",
};

/** The job types a promotion waits on. */
const PROMOTION_JOB_TYPES = ["PLAN", "DEPLOY"] as const;

/** Whether a job of `jobType` can back a promotion (its PLAN or its DEPLOY). */
export function canBackPromotion(jobType: string): boolean {
	return PROMOTION_JOB_TYPES.some((t) => t === jobType);
}

/**
 * Settles the in-flight promotion whose PLAN or DEPLOY job is `jobId`, which ended `outcome` — and
 * only that one: FAILED by the `jobFailed` event, CANCELLED by `jobCancelled`. Returns whether a
 * promotion moved; false when the job backs no promotion or its promotion had already ended.
 *
 * The promotion is addressed by the job itself: its `plan_job_id` or `deploy_job_id` is `jobId`, and
 * it belongs to the job's own project (so to that project's organization). An earlier lookup took ONE
 * in-flight promotion with `LIMIT 1` across every project and failed the wrong one (#6228).
 */
export async function settlePromotionForJob(
	jobId: string,
	outcome: PromotionJobOutcome,
	db: Db = getServiceDb(),
): Promise<boolean> {
	const [job] = await db
		.select({ project_id: jobs.project_id })
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	// A job with no project backs no promotion.
	if (!job?.project_id) return false;
	const where = and(
		eq(environmentPromotions.project_id, job.project_id),
		// Either phase's job can be the one that ended.
		or(eq(environmentPromotions.plan_job_id, jobId), eq(environmentPromotions.deploy_job_id, jobId)),
	);
	const patch = { error_message: OUTCOME_MESSAGE[outcome], completed_at: new Date() };
	// One literal event per outcome, so the write-site census reads each call as its event.
	if (outcome === "CANCELLED") return transitionPromotion(db, where, "jobCancelled", patch);
	return transitionPromotion(db, where, "jobFailed", patch);
}
