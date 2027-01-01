// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How a lifecycle job ENDED, as a system row in the Activity log (#10688, GP-X-11, DECISIONS A-33): the
// seam that knows the outcome is the runner's terminal status report (app/api/jobs/[id]/status), so the
// row is written there, as Alethia (`actor_kind = system`, `via = runner`), after the job row is
// terminal.
//
// Three rules hold it:
//   · EVERYTHING comes from the job row — the org, the project, the environment, the approval, the plan
//     digest and cost. Nothing is read from the runner's request body; the route's runner
//     authentication and job-ownership check (update_job_status) are the only gate in front of it.
//   · ONCE per (job, outcome event). A runner retries its terminal post, and a same-status re-post
//     applies, so the write takes a transaction-scoped advisory lock on (job, event) and writes only
//     when no row for that pair exists yet. Two concurrent posts serialize on the lock.
//   · A lost write is counted and alerts (lib/events/lost-write.ts), and never fails the runner's report.

import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { authzActivityLog, projectEnvironments } from "@/lib/db/schema";
import { systemActor } from "@/lib/events/actor";
import { recordAfterCommit } from "@/lib/events/lost-write";
import { recordActivityEvent } from "@/lib/events/record";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";
import type { EventDetails } from "@/types/jsonb.types";

/** A terminal job status, as the runner reports it. */
export type TerminalStatus = "SUCCESS" | "FAILED" | "CANCELLED";

/** The outcome events a job's end can record. Each is in lib/events/catalogue.json. */
export type JobOutcomeEvent =
	| "plan.succeeded"
	| "plan.failed"
	| "plan.cancelled"
	| "deploy.succeeded"
	| "deploy.failed"
	| "deploy.cancelled"
	| "environment.destroyed"
	| "environment.destroy_failed"
	| "environment.destroy_cancelled"
	| "drift.checked"
	| "drift.found"
	| "drift.failed";

/** The columns of the job row an outcome is read from. */
export interface JobOutcomeRow {
	id: string;
	job_type: string;
	org_id: string | null;
	project_id: string | null;
	environment_id: string | null;
	approval_id: string | null;
	execution_metadata: { drift_posture?: { in_sync: boolean } | null; cost_breakdown?: unknown } | null;
}

/**
 * The outcome event of a job of `jobType` ending `status`, or null when the job type records none (a
 * probe, a scan, a repo analysis) or the outcome cannot be stated truthfully (a drift check that
 * succeeded with no posture says neither "in sync" nor "drifted"). A BUILD's failure or cancellation is
 * its deploy's — the deploy it chains never runs; its success records nothing, because the DEPLOY it
 * queues records its own end.
 */
export function outcomeEventOf(
	jobType: string,
	status: TerminalStatus,
	driftInSync: boolean | null,
): JobOutcomeEvent | null {
	switch (jobType) {
		case "PLAN":
			return status === "SUCCESS" ? "plan.succeeded" : status === "FAILED" ? "plan.failed" : "plan.cancelled";
		case "DEPLOY":
			return status === "SUCCESS" ? "deploy.succeeded" : status === "FAILED" ? "deploy.failed" : "deploy.cancelled";
		case "BUILD":
			return status === "SUCCESS" ? null : status === "FAILED" ? "deploy.failed" : "deploy.cancelled";
		case "DESTROY":
			return status === "SUCCESS"
				? "environment.destroyed"
				: status === "FAILED"
					? "environment.destroy_failed"
					: "environment.destroy_cancelled";
		case "DETECT_DRIFT":
			if (status !== "SUCCESS") return "drift.failed";
			if (driftInSync === null) return null;
			return driftInSync ? "drift.checked" : "drift.found";
		default:
			return null;
	}
}

/**
 * The detail an outcome carries: for a finished plan, the digest a later apply is bound to and the
 * monthly cost change, both references and numbers, never plan output. Null for every other outcome.
 */
export function outcomeDetailsOf(
	event: JobOutcomeEvent,
	planSha256: string | null,
	costBreakdown: unknown,
): EventDetails | null {
	if (event !== "plan.succeeded" || !planSha256) return null;
	return { kind: "plan", plan_sha256: planSha256, cost_delta_monthly: readPlanCostTotals(costBreakdown)?.diffMonthly ?? null };
}

/**
 * Records how job `job` ended, once per (job, outcome). `planSha256` is the digest the route stamped on
 * a succeeded PLAN (read from the job's own metadata). Answers the event written, or null when the job
 * records none, has no org or environment, or the row already exists. Never throws.
 */
export async function recordJobOutcome(
	job: JobOutcomeRow,
	status: TerminalStatus,
	planSha256: string | null,
): Promise<JobOutcomeEvent | null> {
	const { org_id: orgId, environment_id: environmentId } = job;
	if (!orgId || !environmentId) return null;
	const posture = job.execution_metadata?.drift_posture;
	const event = outcomeEventOf(job.job_type, status, posture ? posture.in_sync : null);
	if (!event) return null;
	let written = false;
	await recordAfterCommit(
		() =>
			getServiceDb().transaction(async (tx) => {
				// One writer per (job, event) at a time; the second sees the first's committed row.
				await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`activity-outcome:${job.id}:${event}`}, 0))`);
				const [existing] = await tx
					.select({ id: authzActivityLog.id })
					.from(authzActivityLog)
					.where(
						and(
							eq(authzActivityLog.org_id, orgId),
							eq(authzActivityLog.environment_id, environmentId),
							eq(authzActivityLog.job_id, job.id),
							eq(authzActivityLog.event, event),
						),
					)
					.limit(1);
				if (existing) return;
				await recordActivityEvent(
					{
						orgId,
						actor: systemActor("runner"),
						action: event,
						event,
						resource: { type: "project", id: job.project_id },
						// The environment's name as it is now, read in the insert and scoped to the job's org.
						resourceName: sql`(select ${projectEnvironments.name} from ${projectEnvironments} where ${and(
							eq(projectEnvironments.id, environmentId),
							eq(projectEnvironments.org_id, orgId),
						)})`,
						place: { projectId: job.project_id, environmentId, jobId: job.id, approvalId: job.approval_id },
						details: outcomeDetailsOf(event, planSha256, job.execution_metadata?.cost_breakdown),
					},
					tx,
				);
				written = true;
			}),
		{ path: "system", event, orgId },
	);
	return written ? event : null;
}
