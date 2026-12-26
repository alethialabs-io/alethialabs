// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The failure alert of a job, keyed by what failed. Before this, every FAILED job raised one key,
// `system.job.failed`, which the catalog labelled "Deploy failed": a cluster probe, a drift check, a
// chart scan or a pull request's candidate plan that failed all paged as a failed deploy. Only the
// three lifecycle job types raise a failure alert now, each under its own key; the rest stay in job
// history, where the person who started them already sees the outcome.

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { JOB_FAILURE_KEYS } from "@/lib/alerts/catalog";

/** The facts of a failed job the alert carries. */
export interface FailedJobAlert {
	jobId: string;
	jobType: string;
	orgId: string;
	projectId: string | null;
	environmentId: string | null;
	/** True for a pull request's candidate PLAN, which is not the environment's plan. */
	pullRequestPlan: boolean;
	summary?: string;
}

const TITLES: Record<keyof typeof JOB_FAILURE_KEYS, string> = {
	DEPLOY: "Deploy failed",
	DESTROY: "Destroy failed",
	PLAN: "Plan failed",
};

/** Narrows a job type to one of the three that raise a failure alert. */
function isLifecycleType(jobType: string): jobType is keyof typeof JOB_FAILURE_KEYS {
	return jobType === "DEPLOY" || jobType === "DESTROY" || jobType === "PLAN";
}

/**
 * The alert key a failed job raises, or null when it raises none: any type other than DEPLOY,
 * DESTROY or PLAN, and a pull request's candidate PLAN.
 */
export function jobFailureAlertKey(jobType: string, pullRequestPlan: boolean): string | null {
	if (!isLifecycleType(jobType)) return null;
	if (jobType === "PLAN" && pullRequestPlan) return null;
	return JOB_FAILURE_KEYS[jobType];
}

/** Raises the failure alert of `job`, if its type raises one. Fire-and-forget; never throws. */
export function emitJobFailureAlert(job: FailedJobAlert): void {
	const key = jobFailureAlertKey(job.jobType, job.pullRequestPlan);
	if (!key || !isLifecycleType(job.jobType)) return;
	emitAlertEventSafe(job.orgId, key, {
		title: TITLES[job.jobType],
		summary: job.summary,
		severity: job.jobType === "PLAN" ? "warning" : "critical",
		job_id: job.jobId,
		job_type: job.jobType,
		project_id: job.projectId ?? undefined,
		environment_id: job.environmentId ?? undefined,
	});
}
