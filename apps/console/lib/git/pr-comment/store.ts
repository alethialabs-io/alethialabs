// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database side of the plan-summary comment (GIT-G11).
//
// SERVICE ROLE, KEYED BY RESOLVED ROWS — the same footing as lib/git/pr-loop/store.ts: the comment is
// written at a job's end, before any user is known, and every function takes OUR pull request row id,
// which the loop resolved from a repository the webhook dispatcher re-checked against its installation.
//
// ONE WRITER AT A TIME PER PULL REQUEST. Two candidate plans of one head can end in the same second,
// and both then see every environment answered. Without a lock both would find no comment and both
// would create one — two comments, the spam this unit exists to prevent. So the whole find-or-create
// runs under a transaction-scoped advisory lock on the pull request row: the second writer waits, then
// reads the comment id the first one recorded and edits that comment. The lock is released at commit
// or rollback, so an error path cannot leave it held (the lib/projects/preview-namespace-lock.ts
// pattern).

import { eq, inArray, sql } from "drizzle-orm";
import { getServiceDb, type Tx } from "@/lib/db";
import { gitPrPlans, gitPullRequests, jobs } from "@/lib/db/schema";

/**
 * The pull request a comment goes on: its number, its CURRENT head (a writer for an older head stands
 * down, so a late job cannot put an old summary over a newer one) and the comment it already carries.
 */
export interface CommentTarget {
	number: number;
	headSha: string;
	commentId: string | null;
}

/** What the find-or-create may read and write while it holds the pull request's lock. */
export interface LockedCommentStore {
	/** The pull request's number, head and recorded comment id, or null when the row is gone. */
	target(): Promise<CommentTarget | null>;
	/** Records `commentId` as the pull request's one comment. */
	record(commentId: string): Promise<void>;
}

/** The pull request's number and comment id, read in `tx`. */
async function readTarget(tx: Tx, pullRequestId: string): Promise<CommentTarget | null> {
	const [row] = await tx
		.select({ number: gitPullRequests.number, headSha: gitPullRequests.head_sha, commentId: gitPullRequests.comment_id })
		.from(gitPullRequests)
		.where(eq(gitPullRequests.id, pullRequestId))
		.limit(1);
	return row ?? null;
}

/**
 * Runs `fn` holding pull request `pullRequestId`'s comment lock, with a store over the same
 * transaction. Returns what `fn` returns.
 */
export async function withCommentLock<T>(pullRequestId: string, fn: (store: LockedCommentStore) => Promise<T>): Promise<T> {
	return getServiceDb().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`git-pr-comment:${pullRequestId}`}, 0))`);
		return fn({
			target: () => readTarget(tx, pullRequestId),
			async record(commentId) {
				await tx
					.update(gitPullRequests)
					.set({ comment_id: commentId, updated_at: new Date() })
					.where(eq(gitPullRequests.id, pullRequestId));
			},
		});
	});
}

/**
 * The stored Infracost breakdown of each plan row's PLAN job, by plan row id. A row with no job, or a
 * job that stored no breakdown, is absent from the map.
 */
export async function planCostBreakdowns(prPlanIds: readonly string[]): Promise<Map<string, unknown>> {
	if (prPlanIds.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ id: gitPrPlans.id, executionMetadata: jobs.execution_metadata })
		.from(gitPrPlans)
		.innerJoin(jobs, eq(jobs.id, gitPrPlans.plan_job_id))
		.where(inArray(gitPrPlans.id, [...prPlanIds]));
	const out = new Map<string, unknown>();
	for (const row of rows) {
		const breakdown = row.executionMetadata?.cost_breakdown;
		if (breakdown !== undefined) out.set(row.id, breakdown);
	}
	return out;
}
