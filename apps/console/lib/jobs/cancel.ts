// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// CANCELLING A JOB — one implementation, for the console's action and the CLI's route (#6121), so
// the two surfaces cannot drift apart again. What each surface brings is only how it reaches the
// database (the console through RLS as the actor; the CLI through the service connection beside
// its org-scope predicate) and how it reports the outcome; the rule is here:
//
//   1. The job is read through the caller's tenancy predicate and job visibility. A job outside
//      them is "not found".
//   2. Cancelling takes the permission its operation takes on its target (lib/jobs/operation.ts),
//      enforced through the PDP, beyond the `edit` on the job the caller already checked.
//   3. The flip is the job machine's `cancel` event (lib/state-machines/job.ts): CONDITIONAL on the
//      event's from-set — QUEUED, CLAIMED or PROCESSING — and it stamps `completed_at`. A job that reached a terminal status between the read and the write is not
//      rewritten: nothing flips, and the caller is told it can no longer be cancelled.
//   4. The runner is signalled from what the flip ACTUALLY changed: a row that had been claimed by a
//      runner (its `runner_id` is set) is torn down mid-flight; one still QUEUED needs no signal.
//      The signal goes after the write commits, and a failed delivery never fails the cancel.
//   5. The promotion a cancelled PLAN or DEPLOY backs is settled CANCELLED through the promotion
//      machine (lib/promotions/settle.ts), so it stops holding its target's slot (#9492).
//   6. A lifecycle job no runner held settles its environment out of the in-flight status at once
//      (lib/jobs/settle-env.ts, #9519); a claimed one is settled by its runner's CANCELLED report.

import "server-only";

import { and, eq, inArray, type SQL } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import type { ResolvedScope } from "@/lib/authz/types";
import { getServiceDb, type Tx } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { permissionToCancel } from "@/lib/jobs/operation";
import { settleEnvForCancelledJob } from "@/lib/jobs/settle-env";
import { canBackPromotion, settlePromotionForJob } from "@/lib/promotions/settle";
import { notifyRunnerCancel } from "@/lib/runners/cancel-signal";
import { JOB_EVENTS } from "@/lib/state-machines/job";

/** Runs one unit of work against the database the caller reads through. */
export type RunInScope = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;

/** How a cancel ended. */
export type CancelOutcome =
	| { kind: "cancelled"; signalled: boolean }
	| { kind: "not-found" }
	/** The job is not in a cancellable status (it may have finished between the read and the write). */
	| { kind: "not-cancellable"; status: string }
	/** The target the permission is asked about cannot be named. */
	| { kind: "no-target" };

/**
 * Cancels `jobId` as `actor`, through `run` and the tenancy predicate `where`. The PDP's refusal
 * is THROWN (`ForbiddenError`), as `enforce` throws everywhere, so each surface maps it as it maps
 * any other refusal.
 */
export async function cancelJobAs(
	actor: ResolvedScope,
	jobId: string,
	where: SQL,
	run: RunInScope,
	message = "Cancelled by user",
): Promise<CancelOutcome> {
	const [job] = await run((tx) =>
		tx
			.select({
				status: jobs.status,
				job_type: jobs.job_type,
				project_id: jobs.project_id,
				environment_id: jobs.environment_id,
				config_snapshot: jobs.config_snapshot,
			})
			.from(jobs)
			.where(and(eq(jobs.id, jobId), where))
			.limit(1),
	);
	if (!job) return { kind: "not-found" };

	const permission = permissionToCancel(job);
	if (permission !== null) {
		if (permission.id === null) return { kind: "no-target" };
		await getPdp().enforce(actor, permission.action, { type: permission.type, id: permission.id });
	}

	const [flipped] = await run((tx) =>
		tx
			.update(jobs)
			.set({ status: JOB_EVENTS.cancel.to, error_message: message, completed_at: new Date() })
			.where(and(eq(jobs.id, jobId), where, inArray(jobs.status, [...JOB_EVENTS.cancel.from])))
			.returning({ runner_id: jobs.runner_id }),
	);
	if (!flipped) {
		const [now] = await run((tx) =>
			tx.select({ status: jobs.status }).from(jobs).where(and(eq(jobs.id, jobId), where)).limit(1),
		);
		return { kind: "not-cancellable", status: now?.status ?? job.status };
	}

	// The promotion this PLAN or DEPLOY backs ends with it, releasing its target's slot (#9492). Before
	// the runner signal, so a runner that reports CANCELLED finds it settled (its report settling it
	// again is a no-op). Never fails the cancel.
	if (canBackPromotion(job.job_type)) {
		await settlePromotionForJob(jobId, "CANCELLED").catch(() => {});
	}

	// What the flip changed decides the signal: a runner had claimed it iff its runner_id is set.
	if (flipped.runner_id) {
		await notifyRunnerCancel(flipped.runner_id, jobId).catch(() => {});
		return { kind: "cancelled", signalled: true };
	}
	// No runner held it, so none will post CANCELLED to the job-status route: its environment leaves
	// the in-flight status its enqueue set here (#9519), or every new plan, deploy and destroy there
	// would be refused until the convergence backstop settled it minutes later. Never fails the cancel.
	await settleEnvForCancelledJob(getServiceDb(), jobId, "unclaimed").catch(() => {});
	// A pull-request loop job
	// settles its pull request's check here instead (#8417). Loaded on demand, so a cancel of any
	// other job does not carry the loop's server actions; a failure never fails the cancel.
	if (job.job_type === "PLAN" || job.job_type === "DESIGN_FILE") {
		await import("@/lib/git/pr-loop/job-ended")
			.then((m) => m.settleLoopJobById(jobId, "CANCELLED"))
			.catch(() => {});
	}
	// A DEPLOY re-queued after its runner died may hold a GitHub Deployment `in_progress`; no runner
	// will report this cancel, so it is settled here (GIT-G12). Never fails the cancel.
	if (job.job_type === "DEPLOY") {
		await import("@/lib/git/deployments/record")
			.then((m) => m.settleGitHubDeploymentById(jobId, "CANCELLED"))
			.catch(() => {});
	}
	return { kind: "cancelled", signalled: false };
}
