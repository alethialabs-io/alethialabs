// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the console does when a job ends FAILED — ONE place, so every path that fails a job leaves the
// same state behind.
//
// A job reaches FAILED two ways: the runner reports it (PUT /api/jobs/[id]/status) or the console
// refuses it at claim (/api/jobs/claim — a snapshot whose signature does not verify, or a DEPLOY a
// runner cannot run safely). Setting `jobs.status` is not the whole of a failure. Without the rest, a
// claim-time refusal left the environment QUEUED until the converge sweep, nobody was alerted, and a
// promotion's DEPLOY left the promotion DEPLOYING for good — holding its target environment and its
// one-active-promotion slot, so the redeploy the refusal asked for could not be started (#6228's
// shape). Both paths now call this, in the order the status route has always used.

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { emitJobFailureAlert } from "@/lib/alerts/job-failure";
import { finalizeChartScan } from "@/lib/addons/chart-scan-finalize";
import { finalizeIacScan } from "@/lib/addons/iac-scan-finalize";
import { type EnvStatusDb, type EnvTransitionContext, transitionEnv } from "@/lib/db/env-status";
import type { jobs } from "@/lib/db/schema";
import { setIacSourceStatus } from "@/lib/jobs/finalize-deployment";
import type { Logger } from "@/lib/observability/log";
import { settlePromotionForJob } from "@/lib/promotions/settle";
import { isPullRequestPlanJob, recordPullRequestPlanOutcome } from "@/lib/git/pr-loop/plan-outcome";

/** The columns of a failed job this reads. */
export type FailedJob = Pick<
	typeof jobs.$inferSelect,
	"job_type" | "project_id" | "environment_id" | "org_id" | "execution_metadata" | "idempotency_key"
>;

/**
 * Moves the pull request check of loop job `job`, which ended FAILED. The loop is loaded on demand, so
 * the claim route does not carry its server actions for every other job. Logs and never throws.
 */
async function advanceLoop(job: FailedJob, jlog: Logger): Promise<void> {
	await import("@/lib/git/pr-loop/advance")
		.then((m) => m.advanceAfterLoopJobEnded(job, "FAILED"))
		.catch((err) => jlog.error("advance pull request check error", { err }));
}

/**
 * Moves the "Alethia sync" check of a merge whose fallback PLAN or DEPLOY ended FAILED (#8435). Loaded
 * on demand, like the loop above. Logs and never throws.
 */
async function refreshMergeSync(job: FailedJob, jlog: Logger): Promise<void> {
	// A sync's jobs are always keyed; an unkeyed job is never one, so nothing is loaded for it.
	if (!job.idempotency_key) return;
	await import("@/lib/git/sync/refresh")
		.then((m) => m.refreshSyncCheckAfterJob(job))
		.catch((err) => jlog.error("refresh merge sync check error", { err }));
}

/**
 * Runs the side effects of `job` (id `jobId`) ending FAILED with `errorMessage`. The caller has already
 * written `jobs.status = FAILED`. In order:
 *
 *  1. the failure alert keyed by job type (lib/alerts/job-failure.ts), and `system.project.orphan_risk` when the runner flagged an
 *     interrupted apply;
 *  2. the environment through the env-status CAS — DEPLOY `deployFailed`, DESTROY `destroyFailed`,
 *     PLAN `planFailed` — plus the BYO IaC source's FAILED status for DEPLOY/DESTROY; a pull
 *     request's candidate PLAN instead records its row's outcome and leaves the environment alone;
 *  3. the promotion this job backs, for DEPLOY and PLAN (`settlePromotionForJob`; a no-op otherwise);
 *  4. a chart or IaC scan's result row (`finalizeChartScan` / `finalizeIacScan`);
 *  5. a pull-request loop job moves its pull request's "Alethia plan" check (`advanceAfterLoopJobEnded`)
 *     — a candidate PLAN right after step 2 records its row, a DESIGN_FILE job here — so a job refused
 *     at claim, which never reaches the job-status route, still completes the check (#8417). The status
 *     route leaves a FAILED job's advance to this.
 *
 * Best-effort throughout, as the status route was: each step logs its own error and never throws, so
 * one failing write does not skip the rest.
 */
export async function recordJobFailed(
	db: EnvStatusDb,
	jobId: string,
	job: FailedJob,
	errorMessage: string | null,
	jlog: Logger,
): Promise<void> {
	if (job.org_id) {
		const base = {
			job_id: jobId,
			job_type: job.job_type,
			project_id: job.project_id ?? undefined,
		};
		// Keyed by what failed (lib/alerts/job-failure.ts): DEPLOY, DESTROY or the environment's PLAN.
		// Every other job type, and a pull request's candidate PLAN, raises no failure alert.
		emitJobFailureAlert({
			jobId,
			jobType: job.job_type,
			orgId: job.org_id,
			projectId: job.project_id,
			environmentId: job.environment_id,
			pullRequestPlan: isPullRequestPlanJob(job),
			summary: errorMessage || undefined,
		});
		// A non-cancel mid-apply interruption the runner observed (its 2h deadline or a graceful
		// shutdown-drain) posts FAILED — not CANCELLED — but can still leave cloud resources outside
		// tofu state. When the runner flagged orphan risk, raise the SAME distinct critical alert the
		// cancel path raises so an operator reconciles cloud vs state. The env moves to FAILED via
		// deployFailed below, so no additional env-state change is needed here. (A hard SIGKILL/crash
		// mid-apply is not flagged by the runner; the server-side stale-job reconciler is the backstop.)
		if (job.execution_metadata?.orphan_risk === true) {
			emitAlertEventSafe(job.org_id, "system.project.orphan_risk", {
				title: "Possible orphaned resources after interrupted apply",
				summary:
					"An apply was interrupted mid-flight (timeout or runner shutdown); cloud resources may exist outside tofu state and need reconciliation.",
				severity: "critical",
				...base,
				environment_id: job.environment_id ?? undefined,
				subject_key: `job:${jobId}`,
			});
		}
	}

	// M1: provisioning status lives on the targeted environment. Legacy / non-project jobs without one
	// skip it. Every env-status write goes through the CAS RPC (lib/db/env-status.ts), so a late or
	// racing writer cannot clobber a newer terminal state; a rejected transition is logged and alerted
	// inside transitionEnv and never throws.
	// A pull request's candidate PLAN is not the environment's plan: its failure leaves the environment
	// and any promotion alone, and is recorded on its `git_pr_plans` row (lib/git/pr-loop/plan-outcome.ts).
	if (isPullRequestPlanJob(job)) {
		await recordPullRequestPlanOutcome(jobId, job, "FAILED", null).catch((err) =>
			jlog.error("record pull request plan outcome error", { err }),
		);
		await advanceLoop(job, jlog);
	} else if (job.project_id && job.environment_id) {
		const environmentId = job.environment_id;
		const projectId = job.project_id;
		const move = (context: EnvTransitionContext) =>
			transitionEnv(db, environmentId, context, jobId, { orgId: job.org_id, projectId });
		const moveIac = () =>
			setIacSourceStatus(projectId, environmentId, "FAILED", errorMessage).catch((err) =>
				jlog.error("set iac source status", { err }),
			);
		if (job.job_type === "DEPLOY") {
			await move("deployFailed");
			await moveIac();
			// A merge sync's deploy (GIT-G6): its "Alethia sync" check says the deploy failed (#8435).
			await refreshMergeSync(job, jlog);
			// A promotion's deploy failed → mark the promotion FAILED (no-op otherwise).
			await settlePromotionForJob(jobId, "FAILED").catch((err) =>
				jlog.error("fail promotion (deploy) error", { err }),
			);
		} else if (job.job_type === "DESTROY") {
			await move("destroyFailed");
			await moveIac();
		} else if (job.job_type === "PLAN") {
			await move("planFailed");
			// A merge sync's fallback plan (GIT-G6): its "Alethia sync" check says the plan failed (#8435).
			await refreshMergeSync(job, jlog);
			await settlePromotionForJob(jobId, "FAILED").catch((err) =>
				jlog.error("fail promotion (plan) error", { err }),
			);
		}
	}

	// CHART_SCAN / IAC_SCAN: write the failed scan back onto its chart / IaC source row.
	if (job.job_type === "CHART_SCAN") {
		await finalizeChartScan(jobId).catch((err) => jlog.error("finalize chart scan error", { err }));
	} else if (job.job_type === "IAC_SCAN") {
		await finalizeIacScan(jobId).catch((err) => jlog.error("finalize IaC scan error", { err }));
	} else if (job.job_type === "DESIGN_FILE") {
		// A DESIGN_FILE job that is not the loop's (no loop key) changes nothing in there.
		await advanceLoop(job, jlog);
	}
}
