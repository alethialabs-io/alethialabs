// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WITHDRAWING A JOB NOBODY HAS CLAIMED — the console's own cancel of a job it enqueued and no longer
// wants, with no person behind it to authorize (lib/jobs/cancel.ts is a person's cancel, through the
// PDP). The flip is the job machine's `expire` event (lib/state-machines/job.ts): QUEUED → CANCELLED,
// conditional on the row still being QUEUED in the same statement, so a runner that claimed the job
// first wins (claim_next_job locks QUEUED rows FOR UPDATE SKIP LOCKED; this UPDATE then re-checks and
// skips the claimed row). A job a runner already holds is not withdrawn: tearing a running apply down
// is a person's decision, and the cancel path signals the runner for it.
//
// A withdrawn lifecycle job also settles its environment out of the QUEUED its enqueue set
// (lib/jobs/settle-env.ts): no runner will report it.
//
// Used by the promotion lifecycle (#9492): a DEPLOY the gate evaluation enqueued for a promotion that a
// cancel or a reject ended in the meantime, and the DEPLOY of a promotion a person cancelled.

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { settleEnvForCancelledJob } from "@/lib/jobs/settle-env";
import { log } from "@/lib/observability/log";
import { JOB_EVENTS } from "@/lib/state-machines/job";

/**
 * Cancels `jobId` with `message` if it is still QUEUED (the `expire` event). Returns whether it was
 * withdrawn; false when a runner already claimed it, or it had already ended.
 */
export async function withdrawQueuedJob(db: Db, jobId: string, message: string): Promise<boolean> {
	const withdrawn = await db
		.update(jobs)
		.set({ status: JOB_EVENTS.expire.to, error_message: message, completed_at: new Date() })
		.where(and(eq(jobs.id, jobId), inArray(jobs.status, [...JOB_EVENTS.expire.from])))
		.returning({ id: jobs.id });
	if (withdrawn.length === 0) return false;
	// No runner ran it, so its environment rests where it was before the enqueue (#9507, #9519).
	// Best-effort: the job is withdrawn either way, and the convergence backstop settles what this misses.
	await settleEnvForCancelledJob(db, jobId, "unclaimed").catch((err) =>
		log.error("settle env after withdraw error", { err, job_id: jobId }),
	);
	return true;
}
