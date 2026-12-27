// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// WHAT A JOB IS RELATED TO, AND HOW LONG ITS KIND USUALLY TAKES (Jobs S9, S11). The Details tab's
// "Related jobs" — the plan, the deploy it led to and the drift checks after it, and re-run lineage —
// and the live verdict's "of about 12 min".
//
// - TYPICAL (S9): the median run time of the last TYPICAL_RUNS successful jobs of the same type on
//   the same environment (or the same project, for a job with none), this job excluded. Fewer than
//   TYPICAL_MIN of them is no typical at all: a median of one is a guess shown as a fact.
// - LINEAGE (S11): a re-plan from the Jobs page writes an audit_log row on the NEW job
//   (`component_type` JOB_RERUN_COMPONENT, `changes.rerun_of` the old job; app/server/actions/jobs.ts).
//   audit_log needs a project, so a project-less job's copy carries no lineage; that is the case S12
//   (a `rerun_of` column) would cover, if it ever matters.
// - THE CHAIN: the plan (this job, or the plan it applied), the deploy or destroy that applied it,
//   and up to DRIFT_AFTER drift checks on the environment after that deploy finished.
//
// Every read runs under the reader's RLS scope and the visibility predicate the other job reads use.

import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { type Tx, withScope } from "@/lib/db";
import { auditLog, jobs } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { designWritesOfEnvironment } from "@/lib/projects/design-revision";

/** `audit_log.component_type` of a re-run's lineage row. */
export const JOB_RERUN_COMPONENT = "job";

/** How many recent successful runs the typical duration is the median of. */
export const TYPICAL_RUNS = 10;

/** Fewer successful runs than this, and there is no typical duration. */
export const TYPICAL_MIN = 3;

/** How many drift checks after a deploy the chain lists. */
const DRIFT_AFTER = 3;

/** One job in the chain. */
export interface RelatedJob {
	id: string;
	job_type: string;
	status: string;
	destroy_plan: boolean;
	created_at: string;
}

/** What the Details tab and the verdict read about a job's neighbours. */
export interface JobRelated {
	/** Median seconds of the recent successful runs like this one, or null when there are too few. */
	typical_seconds: number | null;
	/** How many runs that median is over. */
	typical_runs: number;
	/** The job this one re-runs, or null. */
	rerun_of: string | null;
	/** The newest job that re-ran this one, or null. */
	rerun_as: string | null;
	/** Plan → deploy → drift checks, oldest first; this job is one of them when it belongs. */
	chain: RelatedJob[];
	/**
	 * The environment's design writes since this job was queued, which a re-plan would pick up (Jobs
	 * design §4): how many, and when the newest was. Null for a job with no environment.
	 */
	design_since: { writes: number; last_at: string | null } | null;
}

/** The median of `values`; null for none. */
export function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The related-jobs read for job `jobId`; refuses a job the reader cannot see as not found. */
export async function readJobRelated(jobId: string): Promise<JobRelated> {
	return readJobRelatedAs(await authorize("view", { type: "job", id: jobId }), jobId);
}

/**
 * {@link readJobRelated} for an actor the caller already authorized — the CLI route
 * (`GET /api/cli/jobs/{id}/related`), whose credential is not a console session.
 */
export async function readJobRelatedAs(actor: Actor, jobId: string): Promise<JobRelated> {
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx
			.select({
				id: jobs.id,
				job_type: jobs.job_type,
				project_id: jobs.project_id,
				environment_id: jobs.environment_id,
				plan_job_id: jobs.plan_job_id,
				destroy_plan: jobs.destroy_plan,
				created_at: jobs.created_at,
			})
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!job) throw new ActionRefusal("not-found", "Job not found.");

		const durations = await typicalDurations(tx, visible, job);
		const typical = durations.length >= TYPICAL_MIN ? median(durations) : null;
		const lineage = job.project_id ? await readLineage(tx, job.project_id, jobId) : { rerun_of: null, rerun_as: null };
		const chain = await readChain(tx, visible, job);
		const designSince =
			job.project_id && job.environment_id && job.created_at
				? await readDesignSince(tx, job.project_id, job.environment_id, job.created_at)
				: null;
		return {
			typical_seconds: typical === null ? null : Math.round(typical),
			typical_runs: durations.length,
			...lineage,
			chain,
			design_since: designSince,
		};
	});
}

/** A job's type, as the column holds it. */
type JobType = (typeof jobs.$inferSelect)["job_type"];

/** The reader's visibility predicate over `jobs`. */
type Visible = Awaited<ReturnType<typeof jobVisibleTo>>;

/** Seconds each of the last TYPICAL_RUNS successful runs like `job` took, newest first. */
async function typicalDurations(
	tx: Tx,
	visible: Visible,
	job: { id: string; job_type: JobType; project_id: string | null; environment_id: string | null; destroy_plan: boolean },
): Promise<number[]> {
	const where = job.environment_id
		? eq(jobs.environment_id, job.environment_id)
		: job.project_id
			? eq(jobs.project_id, job.project_id)
			: null;
	// A job with neither has no "like this one" worth a number.
	if (!where) return [];
	const rows = await tx
		.select({ seconds: sql<number>`extract(epoch from (${jobs.completed_at} - ${jobs.started_at}))::float8` })
		.from(jobs)
		.where(
			and(
				where,
				visible,
				eq(jobs.job_type, job.job_type),
				eq(jobs.destroy_plan, job.destroy_plan),
				eq(jobs.status, "SUCCESS"),
				ne(jobs.id, job.id),
				sql`${jobs.started_at} is not null and ${jobs.completed_at} is not null`,
			),
		)
		.orderBy(desc(jobs.completed_at))
		.limit(TYPICAL_RUNS);
	return rows.map((r) => Number(r.seconds)).filter((s) => Number.isFinite(s) && s >= 0);
}

/** The re-run lineage of `jobId` on `projectId`'s audit trail. */
async function readLineage(tx: Tx, projectId: string, jobId: string): Promise<{ rerun_of: string | null; rerun_as: string | null }> {
	const rows = await tx
		.select({ component_id: auditLog.component_id, rerun_of: sql<string | null>`${auditLog.changes}->>'rerun_of'` })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.project_id, projectId),
				eq(auditLog.component_type, JOB_RERUN_COMPONENT),
				sql`(${auditLog.component_id} = ${jobId} or ${auditLog.changes}->>'rerun_of' = ${jobId})`,
			),
		)
		.orderBy(desc(auditLog.id))
		.limit(10);
	const own = rows.find((r) => r.component_id === jobId);
	const later = rows.find((r) => r.rerun_of === jobId);
	return { rerun_of: own?.rerun_of ?? null, rerun_as: later?.component_id ?? null };
}

/** The plan → deploy → drift checks chain `job` belongs to. */
async function readChain(
	tx: Tx,
	visible: Visible,
	job: { id: string; job_type: string; environment_id: string | null; plan_job_id: string | null },
): Promise<RelatedJob[]> {
	const planId = job.job_type === "PLAN" ? job.id : job.plan_job_id;
	if (!planId) return [];
	const columns = {
		id: jobs.id,
		job_type: jobs.job_type,
		status: jobs.status,
		destroy_plan: jobs.destroy_plan,
		created_at: jobs.created_at,
		completed_at: jobs.completed_at,
		environment_id: jobs.environment_id,
	};
	const [plan] = await tx.select(columns).from(jobs).where(and(eq(jobs.id, planId), visible)).limit(1);
	const applied = await tx
		.select(columns)
		.from(jobs)
		.where(and(eq(jobs.plan_job_id, planId), inArray(jobs.job_type, ["DEPLOY", "DESTROY"]), visible))
		.orderBy(desc(jobs.created_at))
		.limit(1);
	const apply = applied[0];
	const environmentId = apply?.environment_id ?? plan?.environment_id ?? null;
	const drift =
		apply?.completed_at && environmentId
			? await tx
					.select(columns)
					.from(jobs)
					.where(
						and(
							eq(jobs.environment_id, environmentId),
							eq(jobs.job_type, "DETECT_DRIFT"),
							gt(jobs.created_at, apply.completed_at),
							visible,
						),
					)
					.orderBy(asc(jobs.created_at))
					.limit(DRIFT_AFTER)
			: [];
	return [plan, apply, ...drift]
		.filter((r) => r !== undefined)
		.map((r) => ({
			id: r.id,
			job_type: r.job_type,
			status: r.status,
			destroy_plan: r.destroy_plan,
			created_at: r.created_at.toISOString(),
		}));
}

/**
 * The design writes of environment `environmentId` after `since` — the same audit rows the design
 * revision counts (lib/projects/design-revision.ts) — and the newest one's time.
 */
async function readDesignSince(
	tx: Tx,
	projectId: string,
	environmentId: string,
	since: Date | string,
): Promise<{ writes: number; last_at: string | null }> {
	const [row] = await tx
		.select({ writes: sql<number>`count(*)::int`, last: sql<string | null>`max(${auditLog.created_at})` })
		.from(auditLog)
		.where(and(designWritesOfEnvironment(projectId, environmentId), gt(auditLog.created_at, new Date(since))));
	return { writes: row?.writes ?? 0, last_at: row?.last ? new Date(row.last).toISOString() : null };
}
