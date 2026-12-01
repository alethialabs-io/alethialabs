// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database reads of the sync after a merge (spec git-app-pr-loop.md §4.4, §4.6, GIT-G6).
//
// SERVICE ROLE, KEYED BY RESOLVED ROWS, as the pull-request loop's store is (lib/git/pr-loop/store.ts):
// the sync runs from a webhook delivery or a job's end, before any user is known. Every read starts
// from OUR row ids — a pull request row the loop recorded from a verified delivery, a job the runner
// reported on — and a project is reached only through `projects.design_repo_id`, which names that
// same repository row. The WRITES of the sync are not here: they run as the loop's actor, through
// the management-mode gate (writes.ts).

import { and, asc, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	account,
	gitInstallationRepos,
	gitInstallations,
	gitPrPlans,
	gitPullRequests,
	jobs,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import { findManagedProject, type ManagedProject } from "@/lib/git/pr-loop/store";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { ReviewedPlanFacts } from "./conditions";

/** A merged pull request of a git-managed project, with everything the sync acts on. */
export interface MergedPullRequest {
	pullRequestId: string;
	number: number;
	repoRowId: string;
	/** The head the pull request's check planned, which the merge brought in. */
	headSha: string;
	mergeSha: string;
	mergedAt: Date;
	mergedById: string | null;
	mergedByLogin: string | null;
	repo: GitRepoRef;
	registrationId: string | null;
	installationActive: boolean;
	installedBy: string;
	orgId: string;
	project: ManagedProject;
	/** The merge commit the project's components were last synced to, or null. */
	lastSyncedSha: string | null;
}

/**
 * The merged pull request `pullRequestId` and the git-managed project it merged into, or null when the
 * row is gone, is not merged, or merged into a branch no project of the installation's org is managed
 * from.
 */
export async function loadMergedPullRequest(pullRequestId: string): Promise<MergedPullRequest | null> {
	const [row] = await getServiceDb()
		.select({
			pullRequestId: gitPullRequests.id,
			number: gitPullRequests.number,
			state: gitPullRequests.state,
			headSha: gitPullRequests.head_sha,
			baseRef: gitPullRequests.base_ref,
			mergeSha: gitPullRequests.merge_commit_sha,
			mergedAt: gitPullRequests.merged_at,
			mergedById: gitPullRequests.merged_by_id,
			mergedByLogin: gitPullRequests.merged_by_login,
			repoRowId: gitInstallationRepos.id,
			fullName: gitInstallationRepos.full_name,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			removedAt: gitInstallationRepos.removed_at,
			installationId: gitInstallations.installation_id,
			registrationId: gitInstallations.registration_id,
			installationStatus: gitInstallations.status,
			installedBy: gitInstallations.installed_by,
			orgId: gitInstallations.org_id,
		})
		.from(gitPullRequests)
		.innerJoin(gitInstallationRepos, eq(gitInstallationRepos.id, gitPullRequests.repo_id))
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.where(eq(gitPullRequests.id, pullRequestId))
		.limit(1);
	if (!row || row.state !== "merged" || row.mergeSha === null || row.mergedAt === null) return null;
	const project = await findManagedProject(row.repoRowId, row.baseRef);
	// A project bound to another org than the installation's is never this sync's to write.
	if (!project || project.orgId !== row.orgId) return null;
	const [owner, name] = row.fullName.split("/");
	return {
		pullRequestId: row.pullRequestId,
		number: row.number,
		repoRowId: row.repoRowId,
		headSha: row.headSha,
		mergeSha: row.mergeSha,
		mergedAt: row.mergedAt,
		mergedById: row.mergedById,
		mergedByLogin: row.mergedByLogin,
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
		installationActive: row.installationStatus === "active" && row.removedAt === null,
		installedBy: row.installedBy,
		orgId: row.orgId,
		project,
		lastSyncedSha: await lastSyncedSha(project.projectId),
	};
}

/** The merge commit project `projectId` was last synced to, or null. */
export async function lastSyncedSha(projectId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ sha: projects.last_synced_sha })
		.from(projects)
		.where(eq(projects.id, projectId))
		.limit(1);
	return row?.sha ?? null;
}

/** Every plan row of pull request `pullRequestId` at `headSha`, by environment, with its plan job's facts. */
export async function reviewedPlansForHead(
	pullRequestId: string,
	headSha: string,
): Promise<Map<string, ReviewedPlanFacts>> {
	const rows = await getServiceDb()
		.select({
			environmentId: gitPrPlans.environment_id,
			status: gitPrPlans.status,
			planJobId: gitPrPlans.plan_job_id,
			planSha256: gitPrPlans.plan_sha256,
			fileBlobSha: gitPrPlans.file_blob_sha,
			designRevision: gitPrPlans.design_revision,
			executionMetadata: jobs.execution_metadata,
			completedAt: jobs.completed_at,
			createdAt: jobs.created_at,
		})
		.from(gitPrPlans)
		.leftJoin(jobs, eq(jobs.id, gitPrPlans.plan_job_id))
		.where(and(eq(gitPrPlans.pull_request_id, pullRequestId), eq(gitPrPlans.head_sha, headSha)));
	return new Map(
		rows.map((r) => [
			r.environmentId,
			{
				status: r.status,
				planJobId: r.planJobId,
				planSha256: r.planSha256,
				verdict: r.executionMetadata?.verify_result?.verdict ?? null,
				fileBlobSha: r.fileBlobSha,
				designRevision: r.designRevision,
				plannedAt: r.completedAt ?? r.createdAt ?? null,
			},
		]),
	);
}

/**
 * The Alethia user whose GitHub account has id `githubUserId` (Better Auth's `account` row for the
 * `github` provider, whose account id is the GitHub user id), or null when none is linked.
 */
export async function linkedAlethiaUser(githubUserId: string | null): Promise<string | null> {
	if (!githubUserId) return null;
	const rows = await getServiceDb()
		.select({ userId: account.userId })
		.from(account)
		.where(and(eq(account.providerId, "github"), eq(account.accountId, githubUserId)))
		.orderBy(asc(account.createdAt))
		.limit(2);
	// Two users claiming one GitHub account is not a person the merge can be attributed to.
	return rows.length === 1 ? rows[0].userId : null;
}

/** The names of environments `environmentIds` of project `projectId`, by id. */
export async function environmentNames(projectId: string, environmentIds: readonly string[]): Promise<Map<string, string>> {
	if (environmentIds.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ id: projectEnvironments.id, name: projectEnvironments.name })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, projectId));
	const wanted = new Set(environmentIds);
	return new Map(rows.filter((r) => wanted.has(r.id)).map((r) => [r.id, r.name]));
}

/**
 * The merged pull request the project of a job is synced to, when the project is git-managed: what the
 * end of a sync's own PLAN is traced back through. Null when the project is not git-managed or was
 * never synced from a pull request the loop recorded.
 */
export async function pullRequestOfLastSync(projectId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ pullRequestId: gitPullRequests.id })
		.from(projects)
		.innerJoin(
			gitPullRequests,
			and(eq(gitPullRequests.repo_id, projects.design_repo_id), eq(gitPullRequests.merge_commit_sha, projects.last_synced_sha)),
		)
		.where(and(eq(projects.id, projectId), eq(projects.management_mode, "git")))
		.limit(1);
	return row?.pullRequestId ?? null;
}
