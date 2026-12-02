// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a project's design source stands at, read for a person (#8485): where the design lives, the
// last merge the sync was asked to take, and that sync's attempts. The reads behind `retrySync`
// (retry.ts) and the management-mode state (lib/management-mode/switch.ts), so a retry and the
// state a client shows answer from the same rows.
//
// SERVICE ROLE, KEYED BY A PROJECT THE CALLER AUTHORIZED: every read starts from a project id the
// caller has already passed the PDP for and names its org explicitly, so the org predicate is the
// tenancy wall, as in the CLI settings route.

import { and, count, desc, eq, gte, like } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitPullRequests, type Job, jobs, projects } from "@/lib/db/schema";
import type { gitPullRequestState } from "@/lib/db/schema/enums";
import { parseProposalJobKey, proposalJobKey } from "@/lib/git/pr-loop/job-keys";
import { anySyncAttempt } from "./store";

/** A project's design source as stored: its mode, and the target a git project reads or a switch proposed. */
export interface DesignSource {
	projectId: string;
	mode: "ui" | "git";
	repoRowId: string | null;
	/** `owner/name` of the target repository, or null when no target is recorded (or its row is gone). */
	repository: string | null;
	branch: string | null;
	path: string | null;
	lastSyncedSha: string | null;
}

/** Project `projectId`'s design source in org `orgId`, or null when there is no such project there. */
export async function readDesignSource(projectId: string, orgId: string): Promise<DesignSource | null> {
	const [row] = await getServiceDb()
		.select({
			mode: projects.management_mode,
			repoRowId: projects.design_repo_id,
			repository: gitInstallationRepos.full_name,
			branch: projects.design_branch,
			path: projects.design_path,
			lastSyncedSha: projects.last_synced_sha,
		})
		.from(projects)
		.leftJoin(gitInstallationRepos, eq(gitInstallationRepos.id, projects.design_repo_id))
		.where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
		.limit(1);
	if (!row) return null;
	return { projectId, ...row, repository: row.repository ?? null };
}

/** A pull request row, as the switch and the retry read it. */
export interface PullRequestRow {
	id: string;
	number: number;
	state: (typeof gitPullRequestState.enumValues)[number];
	mergeSha: string | null;
}

/**
 * The newest pull request MERGED into `branch` of repository row `repoRowId`: the merge a git-managed
 * project's sync was last asked to take (every merge into the design branch is synced, sync.ts). Null
 * when none has merged.
 */
export async function latestMergedPullRequest(repoRowId: string, branch: string): Promise<PullRequestRow | null> {
	const [row] = await getServiceDb()
		.select({ id: gitPullRequests.id, number: gitPullRequests.number, state: gitPullRequests.state, mergeSha: gitPullRequests.merge_commit_sha })
		.from(gitPullRequests)
		.where(and(eq(gitPullRequests.repo_id, repoRowId), eq(gitPullRequests.base_ref, branch), eq(gitPullRequests.state, "merged")))
		.orderBy(desc(gitPullRequests.merged_at))
		.limit(1);
	return row ?? null;
}

/** The newest proposal render job of project `projectId`: when the current switch asked for its file. */
export async function latestProposalRender(projectId: string): Promise<{ status: Job["status"]; createdAt: Date } | null> {
	// The prefix of every proposal key of this project, derived from the key function itself.
	const prefix = proposalJobKey(projectId, 1).slice(0, -1);
	const rows = await getServiceDb()
		.select({ status: jobs.status, createdAt: jobs.created_at, key: jobs.idempotency_key })
		.from(jobs)
		.where(and(eq(jobs.project_id, projectId), eq(jobs.job_type, "DESIGN_FILE"), like(jobs.idempotency_key, `${prefix}%`)))
		.orderBy(desc(jobs.created_at))
		.limit(1);
	const row = rows[0];
	if (!row || parseProposalJobKey(row.key) !== projectId) return null;
	return { status: row.status, createdAt: row.createdAt };
}

/**
 * The newest PROPOSAL pull request into `branch` of repository row `repoRowId` opened at or after
 * `since` (the current switch's render): the switch's pull request, whatever state it is in. The row
 * does not record its head branch, so this is the newest proposal into that branch; closing it on a
 * cancel checks its head on GitHub first (switch-close.ts).
 */
export async function latestSwitchPullRequest(repoRowId: string, branch: string, since: Date): Promise<PullRequestRow | null> {
	const [row] = await getServiceDb()
		.select({ id: gitPullRequests.id, number: gitPullRequests.number, state: gitPullRequests.state, mergeSha: gitPullRequests.merge_commit_sha })
		.from(gitPullRequests)
		.where(
			and(
				eq(gitPullRequests.repo_id, repoRowId),
				eq(gitPullRequests.base_ref, branch),
				eq(gitPullRequests.kind, "proposal"),
				gte(gitPullRequests.created_at, since),
			),
		)
		.orderBy(desc(gitPullRequests.created_at))
		.limit(1);
	return row ?? null;
}

/** The sync attempts of one merge commit: how many were queued, and the newest. */
export interface SyncAttempts {
	count: number;
	latest: { id: string; status: Job["status"]; metadata: unknown } | null;
}

/** The sync DESIGN_FILE jobs project `projectId` queued for merge commit `mergeSha` of pull request `pullRequestId`. */
export async function syncAttempts(projectId: string, pullRequestId: string, mergeSha: string): Promise<SyncAttempts> {
	const where = and(eq(jobs.project_id, projectId), eq(jobs.job_type, "DESIGN_FILE"), anySyncAttempt(pullRequestId, mergeSha));
	const db = getServiceDb();
	const [total] = await db.select({ n: count() }).from(jobs).where(where);
	const [latest] = await db
		.select({ id: jobs.id, status: jobs.status, metadata: jobs.execution_metadata })
		.from(jobs)
		.where(where)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	return { count: total?.n ?? 0, latest: latest ?? null };
}
