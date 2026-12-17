// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// FAILING A JOB AT CLAIM — the claim route's refusals (a snapshot whose signature does not verify, a
// capability the runner lacks, a refused runner-token handoff, an unreadable design-file bundle) fail
// the job it has just claimed. Between `claim_next_job` moving the job QUEUED → CLAIMED and that
// refusal, a person can cancel it (lib/jobs/cancel.ts moves CLAIMED → CANCELLED). The failure used to
// write FAILED on the job's id alone, so it turned that terminal CANCELLED into FAILED and ran the
// failure's side effects for a job the person had cancelled (#9419, invariant I1: a terminal job
// status never changes).
//
// So the write is a compare-and-set, like the cancel and `update_job_status`: it flips the row only
// while it is still CLAIMED by the runner that claimed it, and says whether it did. A caller that
// lost the race does nothing more: the job already ended another way.

import { and, eq, type SQL } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { jobs } from "@/lib/db/schema";

/** The predicate a claim-time failure is written under: this job, still CLAIMED, by this runner. */
export function stillClaimedBy(jobId: string, runnerId: string): SQL | undefined {
	return and(eq(jobs.id, jobId), eq(jobs.status, "CLAIMED"), eq(jobs.runner_id, runnerId));
}

/**
 * Fails `jobId` with `reason` if — and only if — it is still CLAIMED by `runnerId`. Returns `true`
 * when this call failed it, `false` when the job had already left CLAIMED (a concurrent cancel), in
 * which case the caller must not run the failure's side effects.
 */
export async function failClaimedJob(
	db: Pick<Db, "update">,
	jobId: string,
	runnerId: string,
	reason: string,
): Promise<boolean> {
	const flipped = await db
		.update(jobs)
		.set({ status: "FAILED", error_message: reason, completed_at: new Date() })
		.where(stillClaimedBy(jobId, runnerId))
		.returning({ id: jobs.id });
	return flipped.length > 0;
}
