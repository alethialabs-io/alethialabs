// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Waiting for a runner" (alert catalogue #5, `system.job.waiting_for_runner`): a lifecycle job has
// sat QUEUED for 15 minutes or more and no live runner that could claim it exists. Before this the
// only signal was the 24-hour auto-cancel (./converge.ts), far too late for work that is silently
// stuck.
//
// One pass, run by the env-convergence task each tick, does both halves:
//   · RAISE one alert per org and pool (the job's cloud identity, else its provider, else the org) —
//     several stuck jobs on one pool are one condition, so they group onto one alert;
//   · RESOLVE every open alert of this signal whose pool has no stuck job any more: a runner claimed
//     the jobs, someone cancelled them, or the 24-hour cancel did.
//
// LIVE matches the claim path's own definition (programmables.sql live_runner_has_capabilities):
// ONLINE, heard from inside runner_liveness_window(), claiming or holding work, advertising every
// capability the job needs, and in the job's pool (managed unless the job requires a self runner, or
// a self runner of the job's org, with the claim's identity and provider filters). It is written out
// here rather than calling that function, which is deliberately not executable outside the claim.

import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { resolveAlert } from "@/lib/alerts/lifecycle";
import { log } from "@/lib/observability/log";

/** The signal's emit key. */
export const WAITING_FOR_RUNNER_KEY = "system.job.waiting_for_runner";

/** How long a lifecycle job may wait QUEUED before it counts as waiting for a runner. */
export const WAITING_FOR_RUNNER_MINUTES = 15;

/** The most stuck jobs one pass reads. */
const SCAN_LIMIT = 500;

const wlog = log.child({ component: "reconcile", reconciler: "waiting-for-runner" });

/**
 * A lifecycle job waiting with no live runner that could claim it. A `type` so `db.execute<T>`
 * accepts it as a row (`Record<string, unknown>`), which an `interface` is not implicitly.
 */
type WaitingJob = {
	job_id: string;
	job_type: string;
	org_id: string;
	project_id: string | null;
	environment_id: string | null;
	cloud_identity_id: string | null;
	provider: string | null;
	queued_minutes: number;
};

/** The pool a waiting job's condition groups by: its cloud identity, else its provider, else the org. */
export function waitingPoolSubject(job: Pick<WaitingJob, "cloud_identity_id" | "provider">): string {
	if (job.cloud_identity_id) return `identity:${job.cloud_identity_id}`;
	if (job.provider) return `provider:${job.provider}`;
	return "pool:org";
}

/** The lifecycle jobs QUEUED past the threshold with no live runner in their pool. */
async function findWaitingJobs(db: Db): Promise<WaitingJob[]> {
	const rows = await db.execute<WaitingJob>(sql`
		SELECT j.id AS job_id, j.job_type, j.org_id, j.project_id, j.environment_id,
		       j.cloud_identity_id, j.provider::text AS provider,
		       floor(extract(epoch FROM now() - j.updated_at) / 60)::int AS queued_minutes
		  FROM public.jobs j
		 WHERE j.status = 'QUEUED'
		   AND j.job_type IN ('DEPLOY', 'DESTROY', 'PLAN')
		   AND j.org_id IS NOT NULL
		   AND j.updated_at < now() - make_interval(mins => ${WAITING_FOR_RUNNER_MINUTES})
		   AND NOT EXISTS (
		     SELECT 1 FROM public.runners r
		      WHERE r.capabilities @> j.required_capabilities
		        AND r.status = 'ONLINE'
		        AND r.last_heartbeat > now() - public.runner_liveness_window()
		        AND (
		          r.last_claim_at > now() - public.runner_liveness_window()
		          OR EXISTS (
		            SELECT 1 FROM public.jobs k
		             WHERE k.runner_id = r.id AND k.status IN ('CLAIMED', 'PROCESSING')
		          )
		        )
		        AND (r.cloud_identity_id IS NULL OR r.cloud_identity_id = j.cloud_identity_id)
		        AND (r.supported_providers IS NULL OR j.provider IS NULL OR j.provider = ANY(r.supported_providers))
		        AND (
		          (r.operator = 'managed' AND NOT j.requires_self_runner)
		          OR (r.operator = 'self' AND r.org_id = j.org_id)
		        )
		   )
		 ORDER BY j.updated_at
		 LIMIT ${SCAN_LIMIT}
	`);
	return [...rows];
}

/** The open alerts of this signal, one row per org and pool. */
async function openWaitingAlerts(db: Db): Promise<{ org_id: string; subject_key: string }[]> {
	const rows = await db.execute<{ org_id: string; subject_key: string }>(sql`
		SELECT DISTINCT org_id, subject_key FROM public.alerts
		 WHERE signal = ${WAITING_FOR_RUNNER_KEY} AND status <> 'resolved'
	`);
	return [...rows];
}

/**
 * Raises "Waiting for a runner" for each org and pool with a stuck job, and resolves it where none
 * is stuck any more. Returns how many conditions were raised and resolved. Never throws per item.
 */
export async function reconcileWaitingForRunner(db: Db): Promise<{ raised: number; resolved: number }> {
	const waiting = await findWaitingJobs(db);
	const byCondition = new Map<string, WaitingJob[]>();
	for (const job of waiting) {
		const key = `${job.org_id}|${waitingPoolSubject(job)}`;
		byCondition.set(key, [...(byCondition.get(key) ?? []), job]);
	}

	const open = await openWaitingAlerts(db);
	const alreadyOpen = new Set(open.map((a) => `${a.org_id}|${a.subject_key}`));

	let raised = 0;
	for (const [condition, jobs] of byCondition) {
		// An alert already open for this pool stays as it is: the tick does not bump it every minute.
		if (alreadyOpen.has(condition)) continue;
		raised += 1;
		const oldest = jobs[0];
		const count = jobs.length;
		emitAlertEventSafe(oldest.org_id, WAITING_FOR_RUNNER_KEY, {
			title: count === 1 ? `A ${oldest.job_type} job is waiting for a runner` : `${count} jobs are waiting for a runner`,
			summary: `No online runner can take ${count === 1 ? "this job" : "these jobs"}: the oldest has been queued for ${oldest.queued_minutes} minutes. Check that a runner for this cloud account is online, or start one. Unclaimed jobs are cancelled after 24 hours.`,
			severity: "warning",
			job_id: oldest.job_id,
			job_type: oldest.job_type,
			project_id: oldest.project_id ?? undefined,
			environment_id: oldest.environment_id ?? undefined,
			subject_key: waitingPoolSubject(oldest),
		});
	}

	let resolved = 0;
	for (const a of open) {
		if (byCondition.has(`${a.org_id}|${a.subject_key}`)) continue;
		try {
			const outcome = await resolveAlert(a.org_id, WAITING_FOR_RUNNER_KEY, a.subject_key);
			resolved += outcome.resolved.length > 0 ? 1 : 0;
		} catch (err) {
			wlog.error("could not resolve a waiting-for-runner alert", { err, org_id: a.org_id });
		}
	}
	return { raised, resolved };
}
