// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTLING THE ENVIRONMENT OF A CANCELLED LIFECYCLE JOB (#9519) — one function for every path that
// cancels a PLAN, DEPLOY or DESTROY, so the environment leaves the in-flight status the enqueue put it
// in at once instead of minutes later.
//
// Enqueuing a lifecycle job moves its environment to QUEUED (the `enqueue*` events), and every further
// plan, deploy or destroy there is refused while it is in flight. Before this module a cancel moved
// only the job: the environment stayed QUEUED — refusing every new operation with a 409 — until the
// convergence backstop (lib/reconcile/converge.ts) settled it, 5 to 6 minutes later in production.
// The same held for a promotion's DEPLOY the console withdrew before a runner claimed it (#9507).
//
// Where the environment settles depends on whether a runner ever held the job:
//
//   * `unclaimed` — cancelled or withdrawn while QUEUED. No runner ran it, so it changed nothing in
//     the cloud, whatever its type: the environment returns to the resting state its footprint says,
//     exactly where a plan leaves it (`planSuccessContext`: ACTIVE when deployed, FAILED over a partial
//     first deploy, DRAFT otherwise). Nothing else will report: no runner holds it.
//   * `runnerCancelled` — a runner reported it CANCELLED (it tore down a claimed job). A PLAN is
//     read-only and rests by footprint as above; a DEPLOY or DESTROY may have applied part of its
//     change, so it settles FAILED ("needs attention"), as the convergence backstop settles it.
//
// Every move is the environment machine's compare-and-set (`transitionEnv`), so an environment that
// already moved on is left alone; and it is skipped while ANOTHER lifecycle job is in flight on the
// environment, whose runner will write the outcome — the same rule the backstop applies. A pull
// request's candidate PLAN is not the environment's plan and never moves it.
//
// Keep this module free of lib/auth and lib/authz/guard: the runner-callback routes import it.

import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { planSuccessContext, readEnvFootprint, transitionEnv } from "@/lib/db/env-status";
import { jobs } from "@/lib/db/schema";
import { isPullRequestPlanJob } from "@/lib/git/pr-loop/plan-outcome";
import { JOB_IN_FLIGHT } from "@/lib/state-machines/job";

/** How a cancelled job ended: withdrawn before any runner held it, or torn down by its runner. */
export type CancelledJobEnd = "unclaimed" | "runnerCancelled";

/** The job types that own their environment's lifecycle status. */
const LIFECYCLE_JOB_TYPES = ["PLAN", "DEPLOY", "DESTROY"] as const;

/** Whether `jobType` is a lifecycle job (moves its environment's status). */
function isLifecycle(jobType: string): jobType is (typeof LIFECYCLE_JOB_TYPES)[number] {
	return LIFECYCLE_JOB_TYPES.some((t) => t === jobType);
}

/**
 * Moves the environment of cancelled job `jobId` out of the in-flight status its enqueue set, as
 * `end` says (see the header). Returns whether the environment moved; false for a job that is not a
 * lifecycle job, has no environment, is a pull request's candidate PLAN, shares the environment with
 * another job in flight, or whose environment had already moved on. Never throws on a lost race.
 */
export async function settleEnvForCancelledJob(db: Db, jobId: string, end: CancelledJobEnd): Promise<boolean> {
	const [job] = await db
		.select({
			job_type: jobs.job_type,
			environment_id: jobs.environment_id,
			project_id: jobs.project_id,
			org_id: jobs.org_id,
			idempotency_key: jobs.idempotency_key,
		})
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	if (!job?.environment_id || !isLifecycle(job.job_type) || isPullRequestPlanJob(job)) return false;
	const environmentId = job.environment_id;

	// Another lifecycle job still in flight on the environment owns its status: leave it to that one.
	const [other] = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.environment_id, environmentId),
				ne(jobs.id, jobId),
				inArray(jobs.job_type, [...LIFECYCLE_JOB_TYPES]),
				inArray(jobs.status, [...JOB_IN_FLIGHT]),
			),
		)
		.limit(1);
	if (other) return false;

	const meta = { orgId: job.org_id, projectId: job.project_id };
	// The two FAILED settles are named literally, so the write-site census reads each as its event.
	if (end === "runnerCancelled" && job.job_type === "DEPLOY") return transitionEnv(db, environmentId, "deployFailed", jobId, meta);
	if (end === "runnerCancelled" && job.job_type === "DESTROY") return transitionEnv(db, environmentId, "destroyFailed", jobId, meta);
	return transitionEnv(db, environmentId, planSuccessContext(await readEnvFootprint(db, environmentId)), jobId, meta);
}
