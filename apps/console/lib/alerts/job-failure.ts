// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The failure alert of a job, keyed by what failed. Before this, every FAILED job raised one key,
// `system.job.failed`, which the catalog labelled "Deploy failed": a cluster probe, a drift check, a
// chart scan or a pull request's candidate plan that failed all paged as a failed deploy. Only the
// three lifecycle job types raise a failure alert now, each under its own key; the rest stay in job
// history, where the person who started them already sees the outcome.

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { JOB_FAILURE_KEYS } from "@/lib/alerts/catalog";
import { environmentFacts } from "@/lib/alerts/context";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";
import type { AlertSeverity, EnvironmentStage } from "@/lib/db/schema/enums";

/** The key of "Cluster missing" (lib/clusters/missing.ts). */
export const CLUSTER_MISSING_KEY = "system.project.cluster_missing";

/** The key of "Auto-teardown gave up" (lib/reconcile/reap.ts). */
export const REAP_GAVE_UP_KEY = "system.project.reap_gave_up";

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

/**
 * The condition a lifecycle job's failure is about: its environment, so the next run of the same
 * type there resolves it. A job with no environment (legacy) is its own condition.
 */
export function jobFailureSubject(environmentId: string | null, jobId: string): string {
	return environmentId ? `env:${environmentId}` : `job:${jobId}`;
}

/**
 * The severity of a failure: a destroy is critical anywhere (the infra may still bill); a deploy is
 * critical in production and a warning elsewhere; a plan is a warning.
 */
export function jobFailureSeverity(
	jobType: keyof typeof JOB_FAILURE_KEYS,
	stage: EnvironmentStage | undefined,
): AlertSeverity {
	if (jobType === "DESTROY") return "critical";
	if (jobType === "PLAN") return "warning";
	return stage === "production" ? "critical" : "warning";
}

/** Raises the failure alert of `job`, if its type raises one. Fire-and-forget; never throws. */
export function emitJobFailureAlert(job: FailedJobAlert): void {
	const key = jobFailureAlertKey(job.jobType, job.pullRequestPlan);
	if (!key || !isLifecycleType(job.jobType)) return;
	const jobType = job.jobType;
	void (async () => {
		const facts = job.environmentId ? await environmentFacts(job.environmentId).catch(() => null) : null;
		emitAlertEventSafe(job.orgId, key, {
			title: TITLES[jobType],
			summary: job.summary,
			severity: jobFailureSeverity(jobType, facts?.stage),
			job_id: job.jobId,
			job_type: jobType,
			project_id: job.projectId ?? undefined,
			environment_id: job.environmentId ?? undefined,
			...(facts ? { environment_stage: facts.stage } : {}),
			subject_key: jobFailureSubject(job.environmentId, job.jobId),
		});
	})();
}

/** A lifecycle job that ended SUCCESS. */
export interface SucceededJob {
	orgId: string;
	jobType: string;
	environmentId: string | null;
	pullRequestPlan: boolean;
}

/**
 * Resolves what a successful lifecycle job ends (design: COVERAGE §0.1 #1–3, #10, #11): the next
 * DEPLOY, DESTROY or environment PLAN that succeeds resolves that type's failure on the environment.
 * A successful DEPLOY also ends "Cluster missing" (the cluster exists again); a successful DESTROY
 * ends "Cluster missing" and "Auto-teardown gave up" (there is nothing left to tear down or miss).
 * Fire-and-forget; never throws.
 */
export function resolveJobSuccess(job: SucceededJob): void {
	if (!job.environmentId || !isLifecycleType(job.jobType)) return;
	if (job.jobType === "PLAN" && job.pullRequestPlan) return;
	const env = `env:${job.environmentId}`;
	resolveAlertSafe(job.orgId, JOB_FAILURE_KEYS[job.jobType], env);
	if (job.jobType === "DEPLOY") resolveAlertSafe(job.orgId, CLUSTER_MISSING_KEY, env);
	if (job.jobType === "DESTROY") resolveEnvironmentDestroyed(job.orgId, job.environmentId);
}

/** What an environment that no longer exists can no longer be: every condition keyed on it. */
const ENDED_BY_DESTROY = [
	JOB_FAILURE_KEYS.DESTROY,
	CLUSTER_MISSING_KEY,
	REAP_GAVE_UP_KEY,
	"system.project.cluster_unreachable",
	"system.project.drift",
] as const;

/**
 * Resolves every condition of an environment that reached DESTROYED — by a successful DESTROY or by
 * a person recording it destroyed after its cluster went missing. Its delivery drift goes too.
 * Fire-and-forget; never throws.
 */
export function resolveEnvironmentDestroyed(orgId: string, environmentId: string): void {
	const env = `env:${environmentId}`;
	for (const key of ENDED_BY_DESTROY) resolveAlertSafe(orgId, key, env);
	resolveAlertSafe(orgId, "system.project.drift", `delivery:${environmentId}`);
}
