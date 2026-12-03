// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database side of the pull-request loop (spec git-app-pr-loop.md §4.4, §4.8, GIT-G5).
//
// SERVICE ROLE, KEYED BY RESOLVED ROWS. The loop runs from a webhook delivery or a job's end, before
// any user is known, so it reads and writes on the service role. It never resolves a tenant itself:
// every function takes OUR row ids — the repository the dispatcher re-checked against the installation
// (lib/git/webhooks/dispatch.ts), or a pull request row found from that repository — and the database
// derives each child row's org from its parent (programmables.sql), so a write cannot land in another
// org. A project is found only through `projects.design_repo_id`, which names that same repository row.

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	type GitPrPlanStatus,
	type GitPullRequestKind,
	gitInstallationRepos,
	gitInstallations,
	gitPrPlans,
	gitPullRequests,
	jobs,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { PullRequestOpenedVia } from "./opened-via";

/** The status a new plan row starts in. */
const QUEUED: GitPrPlanStatus = "queued";

/** A project managed in git from one repository and branch. */
export interface ManagedProject {
	projectId: string;
	orgId: string;
	designBranch: string;
	designPath: string;
	/**
	 * `projects.pr_plan_environments` (#8483): the environment ids that get a candidate PLAN on a pull
	 * request, or null (or absent) for every changed environment.
	 */
	prPlanEnvironmentIds?: readonly string[] | null;
}

/**
 * The git-managed project whose design lives on `branch` of repository row `repoRowId`, or null.
 * When several projects share one repository and branch (each with its own design path), the oldest is
 * the one the loop plans; the pull request row holds one check.
 */
export async function findManagedProject(repoRowId: string, branch: string): Promise<ManagedProject | null> {
	const [row] = await getServiceDb()
		.select({
			projectId: projects.id,
			orgId: projects.org_id,
			designBranch: projects.design_branch,
			designPath: projects.design_path,
			prPlanEnvironmentIds: projects.pr_plan_environments,
		})
		.from(projects)
		.where(
			and(
				eq(projects.management_mode, "git"),
				eq(projects.design_repo_id, repoRowId),
				eq(projects.design_branch, branch),
			),
		)
		.orderBy(asc(projects.created_at))
		.limit(1);
	if (!row || row.orgId === null || row.designBranch === null || row.designPath === null) return null;
	return {
		projectId: row.projectId,
		orgId: row.orgId,
		designBranch: row.designBranch,
		designPath: row.designPath,
		prPlanEnvironmentIds: row.prPlanEnvironmentIds,
	};
}

/** What a `pull_request` event says about one pull request. */
export interface PullRequestFacts {
	repoRowId: string;
	number: number;
	headSha: string;
	headRef: string;
	baseRef: string;
	state: "open" | "closed" | "merged";
	isFork: boolean;
	authorId: string | null;
	authorLogin: string | null;
	mergedById: string | null;
	mergedByLogin: string | null;
	mergeCommitSha: string | null;
	mergedAt: Date | null;
	/**
	 * How the pull request was opened and for whom (#8482, opened-via.ts). Left out, the row's recorded
	 * values are not touched. Given, it fills a row that has none: the FIRST value recorded is kept, so a
	 * later webhook's `push` never overwrites the writer's `cli`, and a second requester updating the
	 * same pull request does not re-attribute it.
	 */
	origin?: { openedVia: PullRequestOpenedVia | null; openedForUserId: string | null };
	/**
	 * The client an `alethia-agent` marker in the body names, as the webhook just saw it (null: none).
	 * ADVISORY only. Left out, the recorded hint is not touched.
	 */
	agentHint?: string | null;
}

/** The kind a pull request is opened as, from its head branch: the loop's own branches, or a person's. */
export function kindForHeadRef(headRef: string): GitPullRequestKind {
	if (headRef.startsWith("alethia/proposal-")) return "proposal";
	// A re-scan pull request (GIT-G12) is a change to the design file like a person's: planned the same way.
	if (headRef.startsWith("alethia/change-") || headRef.startsWith("alethia/rescan-")) return "change";
	return "external";
}

/**
 * Creates or updates the row of a pull request and returns its id and the check it holds for its
 * CURRENT head. A new head clears the check id, because a check belongs to one commit. The kind is
 * decided once, when the row is created.
 */
export async function upsertPullRequest(facts: PullRequestFacts): Promise<{ id: string; checkRunId: string | null }> {
	const merged = facts.state === "merged";
	const [row] = await getServiceDb()
		.insert(gitPullRequests)
		.values({
			repo_id: facts.repoRowId,
			number: facts.number,
			head_sha: facts.headSha,
			base_ref: facts.baseRef,
			state: facts.state,
			kind: kindForHeadRef(facts.headRef),
			is_fork: facts.isFork,
			author_id: facts.authorId,
			author_login: facts.authorLogin,
			merged_by_id: merged ? facts.mergedById : null,
			merged_by_login: merged ? facts.mergedByLogin : null,
			merge_commit_sha: merged ? facts.mergeCommitSha : null,
			merged_at: merged ? facts.mergedAt : null,
			opened_via: facts.origin?.openedVia ?? null,
			opened_for_user_id: facts.origin?.openedVia ? facts.origin.openedForUserId : null,
			agent_hint: facts.agentHint ?? null,
		})
		.onConflictDoUpdate({
			target: [gitPullRequests.repo_id, gitPullRequests.number],
			set: {
				check_run_id: sql`CASE WHEN ${gitPullRequests.head_sha} = excluded.head_sha THEN ${gitPullRequests.check_run_id} ELSE NULL END`,
				head_sha: sql`excluded.head_sha`,
				base_ref: sql`excluded.base_ref`,
				state: sql`excluded.state`,
				is_fork: sql`excluded.is_fork`,
				merged_by_id: sql`excluded.merged_by_id`,
				merged_by_login: sql`excluded.merged_by_login`,
				merge_commit_sha: sql`excluded.merge_commit_sha`,
				merged_at: sql`excluded.merged_at`,
				...(facts.origin === undefined
					? {}
					: {
							// Both read the row as it was: the person is recorded with the first source, never alone.
							opened_for_user_id: sql`CASE WHEN ${gitPullRequests.opened_via} IS NULL THEN excluded.opened_for_user_id ELSE ${gitPullRequests.opened_for_user_id} END`,
							opened_via: sql`coalesce(${gitPullRequests.opened_via}, excluded.opened_via)`,
						}),
				...(facts.agentHint === undefined ? {} : { agent_hint: sql`excluded.agent_hint` }),
				updated_at: new Date(),
			},
		})
		.returning({ id: gitPullRequests.id, checkRunId: gitPullRequests.check_run_id });
	return row;
}

/** Marks every plan of pull request `pullRequestId` for a head other than `headSha` superseded. */
export async function supersedeOtherHeads(pullRequestId: string, headSha: string): Promise<void> {
	await getServiceDb()
		.update(gitPrPlans)
		.set({ status: "superseded", updated_at: new Date() })
		.where(
			and(
				eq(gitPrPlans.pull_request_id, pullRequestId),
				ne(gitPrPlans.head_sha, headSha),
				ne(gitPrPlans.status, "superseded"),
			),
		);
}

/** Records the check of pull request `pullRequestId` for `headSha`, unless the row has moved on. */
export async function recordCheckRun(pullRequestId: string, headSha: string, checkRunId: string): Promise<void> {
	await getServiceDb()
		.update(gitPullRequests)
		.set({ check_run_id: checkRunId, updated_at: new Date() })
		.where(and(eq(gitPullRequests.id, pullRequestId), eq(gitPullRequests.head_sha, headSha)));
}

/** Everything the loop needs to act on a pull request again after a job ends. */
export interface LoopContext {
	pullRequestId: string;
	headSha: string;
	checkRunId: string | null;
	state: "open" | "closed" | "merged";
	isFork: boolean;
	repo: GitRepoRef;
	registrationId: string | null;
	installationActive: boolean;
	installedBy: string;
	orgId: string;
	project: ManagedProject | null;
}

/** The loop context of pull request row `pullRequestId`, or null when the row is gone. */
export async function loadLoopContext(pullRequestId: string): Promise<LoopContext | null> {
	const [row] = await getServiceDb()
		.select({
			pullRequestId: gitPullRequests.id,
			headSha: gitPullRequests.head_sha,
			checkRunId: gitPullRequests.check_run_id,
			state: gitPullRequests.state,
			isFork: gitPullRequests.is_fork,
			baseRef: gitPullRequests.base_ref,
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
	if (!row) return null;
	const [owner, name] = row.fullName.split("/");
	const project = await findManagedProject(row.repoRowId, row.baseRef);
	return {
		pullRequestId: row.pullRequestId,
		headSha: row.headSha,
		checkRunId: row.checkRunId,
		state: row.state,
		isFork: row.isFork,
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
		installationActive: row.installationStatus === "active" && row.removedAt === null,
		installedBy: row.installedBy,
		orgId: row.orgId,
		// A project bound to another org than the installation's is not this loop's to plan.
		project: project && project.orgId === row.orgId ? project : null,
	};
}

/**
 * Creates the plan rows of `environmentIds` for one pull request head, `queued`, and returns each row
 * with its environment. A row that already exists for that head is returned as it is.
 */
export async function createPlanRows(
	pullRequestId: string,
	headSha: string,
	fileBlobSha: string,
	environmentIds: readonly string[],
	designRevisions: ReadonlyMap<string, string>,
): Promise<Array<{ id: string; environmentId: string; status: GitPrPlanStatus }>> {
	if (environmentIds.length === 0) return [];
	const db = getServiceDb();
	await db
		.insert(gitPrPlans)
		.values(
			environmentIds.map((environmentId) => ({
				pull_request_id: pullRequestId,
				environment_id: environmentId,
				head_sha: headSha,
				file_blob_sha: fileBlobSha,
				design_revision: designRevisions.get(environmentId) ?? null,
				status: QUEUED,
			})),
		)
		.onConflictDoNothing({
			target: [gitPrPlans.pull_request_id, gitPrPlans.environment_id, gitPrPlans.head_sha],
		});
	return db
		.select({ id: gitPrPlans.id, environmentId: gitPrPlans.environment_id, status: gitPrPlans.status })
		.from(gitPrPlans)
		.where(
			and(
				eq(gitPrPlans.pull_request_id, pullRequestId),
				eq(gitPrPlans.head_sha, headSha),
				inArray(gitPrPlans.environment_id, [...environmentIds]),
			),
		);
}

/** Moves plan row `id` to `status`, unless it was superseded meanwhile. */
export async function setPlanRowStatus(id: string, status: "skipped" | "failed"): Promise<void> {
	await getServiceDb()
		.update(gitPrPlans)
		.set({ status, updated_at: new Date() })
		.where(and(eq(gitPrPlans.id, id), ne(gitPrPlans.status, "superseded")));
}

/** One plan row of a head, with what the check shows of it. */
export interface HeadPlanRow {
	id: string;
	environmentId: string;
	environmentName: string;
	status: GitPrPlanStatus;
	planSha256: string | null;
	verdict: string | null;
	/** True when the row's PLAN job exists and a runner never started it (`jobs.started_at` unset). */
	jobNotStarted: boolean;
}

/** Every plan row of pull request `pullRequestId` at `headSha`, with its environment's name and verdict. */
export async function planRowsForHead(pullRequestId: string, headSha: string): Promise<HeadPlanRow[]> {
	const rows = await getServiceDb()
		.select({
			id: gitPrPlans.id,
			environmentId: gitPrPlans.environment_id,
			environmentName: projectEnvironments.name,
			status: gitPrPlans.status,
			planSha256: gitPrPlans.plan_sha256,
			executionMetadata: jobs.execution_metadata,
			jobId: jobs.id,
			jobStartedAt: jobs.started_at,
		})
		.from(gitPrPlans)
		.innerJoin(projectEnvironments, eq(projectEnvironments.id, gitPrPlans.environment_id))
		.leftJoin(jobs, eq(jobs.id, gitPrPlans.plan_job_id))
		.where(and(eq(gitPrPlans.pull_request_id, pullRequestId), eq(gitPrPlans.head_sha, headSha)))
		.orderBy(asc(projectEnvironments.name));
	return rows.map((r) => ({
		id: r.id,
		environmentId: r.environmentId,
		environmentName: r.environmentName,
		status: r.status,
		planSha256: r.planSha256,
		verdict: r.executionMetadata?.verify_result?.verdict ?? null,
		jobNotStarted: r.jobId !== null && r.jobStartedAt === null,
	}));
}

/**
 * The design-file job of a pull request head, by its key: its status, posted metadata and whether a
 * runner ever started it.
 */
export async function designFileJobFor(
	projectId: string,
	key: string,
): Promise<{ status: string; executionMetadata: unknown; startedAt: Date | null } | null> {
	const [row] = await getServiceDb()
		.select({ status: jobs.status, executionMetadata: jobs.execution_metadata, startedAt: jobs.started_at })
		.from(jobs)
		.where(and(eq(jobs.project_id, projectId), eq(jobs.job_type, "DESIGN_FILE"), eq(jobs.idempotency_key, key)))
		.limit(1);
	return row ?? null;
}

/** The pull request and head plan row `prPlanId` belongs to, or null when the row is gone. */
export async function planRowHead(prPlanId: string): Promise<{ pullRequestId: string; headSha: string } | null> {
	const [row] = await getServiceDb()
		.select({ pullRequestId: gitPrPlans.pull_request_id, headSha: gitPrPlans.head_sha })
		.from(gitPrPlans)
		.where(eq(gitPrPlans.id, prPlanId))
		.limit(1);
	return row ?? null;
}

/** The Alethia user who bound installation row `gitInstallationId`, or null when the row is gone. */
export async function installationInstaller(gitInstallationId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ installedBy: gitInstallations.installed_by })
		.from(gitInstallations)
		.where(eq(gitInstallations.id, gitInstallationId))
		.limit(1);
	return row?.installedBy ?? null;
}

/** The fields of a job the loop reads to settle it, by id, or null when the job is gone. */
export async function loopJobById(
	jobId: string,
): Promise<Pick<typeof jobs.$inferSelect, "job_type" | "idempotency_key" | "execution_metadata"> | null> {
	const [row] = await getServiceDb()
		.select({
			job_type: jobs.job_type,
			idempotency_key: jobs.idempotency_key,
			execution_metadata: jobs.execution_metadata,
		})
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	return row ?? null;
}
