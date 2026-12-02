// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE OPEN CHANGE PULL REQUEST of a project, read from its render jobs (spec git-app-pr-loop.md §4.3,
// GIT-G9b).
//
// A project has at most one change pull request worth carrying forward: the one its latest OPENED
// outcome names, while GitHub still reports it open (`git_pull_requests.state`, kept by the loop's
// webhook). Everything G9b does starts from it:
//   - the render's end commits to ITS branch, so an edit after a sync updates the same pull request;
//   - the reconcile after a sync (lib/git/change-conflict/reconcile.ts) carries it onto the new file,
//     or marks it conflicted;
//   - a start is refused while it is marked conflicted and nothing was done about it.

import { and, desc, eq, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { gitPullRequests, jobs, projects } from "@/lib/db/schema";
import { changeJobKeyProjectPrefix, parseChangeJobKey } from "./keys";
import { type OpenedChangeOutcome, readChangeOutcome } from "./outcome";

/** How many of a project's latest change renders are searched for its open pull request. */
const HISTORY_DEPTH = 25;

/** Where an open change pull request writes. `path` is null for an outcome recorded before G9b. */
export interface OpenChangeTarget {
	repoRowId: string;
	branch: string;
	path: string | null;
}

/** The open change pull request of a project and the render job that last recorded it. */
export interface OpenChange {
	/** The render job whose outcome names it; a reconcile records onto this job. */
	jobId: string;
	/** Who asked for that render: the person a reconcile re-renders as. */
	userId: string;
	/** The synced commit its file was rendered from. */
	baseSha: string;
	target: OpenChangeTarget;
	outcome: OpenedChangeOutcome;
}

/** A project's change history, as far as G9b needs it. */
export interface ChangeHistory {
	/** True when the newest render has not ended yet: a reconcile waits for it. */
	inFlight: boolean;
	/**
	 * The synced commit the newest render started from, or null when there is none. A reconcile
	 * re-renders at most once per synced commit: a render on it that did not open is left to the person.
	 */
	newestBaseSha: string | null;
	open: OpenChange | null;
}

/** One render job, as the history reads it. */
interface HistoryRow {
	id: string;
	userId: string;
	status: string;
	key: string | null;
	executionMetadata: unknown;
}

/**
 * The change history of `projectId`: whether a render is in flight, and the open change pull request.
 * `orgId`, when given, must be the project's org (an actor's read). `excludeJobId` is a render whose
 * end is being handled, and does not count as in flight or as a prior pull request. Service role:
 * the org match is in the query.
 */
export async function readOpenChange(projectId: string, orgId: string | null, excludeJobId?: string): Promise<ChangeHistory> {
	const db = getServiceDb();
	const rows: HistoryRow[] = await db
		.select({
			id: jobs.id,
			userId: jobs.user_id,
			status: jobs.status,
			key: jobs.idempotency_key,
			executionMetadata: jobs.execution_metadata,
		})
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				orgId === null ? undefined : eq(jobs.org_id, orgId),
				eq(jobs.job_type, "DESIGN_FILE"),
				sql`starts_with(${jobs.idempotency_key}, ${changeJobKeyProjectPrefix(projectId)})`,
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(HISTORY_DEPTH);
	const history = rows.filter((r) => r.id !== excludeJobId);
	const newest = history[0];
	const inFlight =
		newest !== undefined &&
		readChangeOutcome(newest.executionMetadata) === null &&
		newest.status !== "FAILED" &&
		newest.status !== "CANCELLED";
	const newestBaseSha = newest ? (parseChangeJobKey(newest.key)?.baseSha ?? null) : null;

	for (const row of history) {
		const outcome = readChangeOutcome(row.executionMetadata);
		if (outcome?.status !== "opened") continue;
		const key = parseChangeJobKey(row.key);
		if (!key) continue;
		const open = await stillOpen(projectId, row, key.baseSha, outcome);
		return { inFlight, newestBaseSha, open };
	}
	return { inFlight, newestBaseSha, open: null };
}

/** The open change of `row`'s outcome, or null when GitHub no longer reports that pull request open. */
async function stillOpen(
	projectId: string,
	row: HistoryRow,
	baseSha: string,
	outcome: OpenedChangeOutcome,
): Promise<OpenChange | null> {
	const db = getServiceDb();
	let repoRowId = outcome.target?.repo_row_id ?? null;
	if (repoRowId === null) {
		// An outcome recorded before G9b names no repository: it was the project's design repository.
		const [project] = await db.select({ repoId: projects.design_repo_id }).from(projects).where(eq(projects.id, projectId)).limit(1);
		repoRowId = project?.repoId ?? null;
	}
	if (repoRowId === null) return null;
	const [pr] = await db
		.select({ state: gitPullRequests.state, baseRef: gitPullRequests.base_ref })
		.from(gitPullRequests)
		.where(and(eq(gitPullRequests.repo_id, repoRowId), eq(gitPullRequests.number, outcome.number)))
		.limit(1);
	if (!pr || pr.state !== "open") return null;
	return {
		jobId: row.id,
		userId: row.userId,
		baseSha,
		target: { repoRowId, branch: outcome.target?.branch ?? pr.baseRef, path: outcome.target?.path ?? null },
		outcome,
	};
}
