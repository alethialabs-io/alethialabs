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

import { and, asc, desc, eq, inArray, like, or } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	account,
	applyApprovals,
	gitInstallationRepos,
	gitInstallations,
	gitPrPlans,
	gitPullRequests,
	type Job,
	jobs,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import type { GitPullRequestKind } from "@/lib/db/schema/enums";
import { findManagedProject, type ManagedProject } from "@/lib/git/pr-loop/store";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { ReviewedPlanFacts } from "./conditions";
import { syncDeployStoredKey, syncJobKeyStem, syncPlanStoredKey } from "./keys";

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

/** The merged pull request row with its repository and installation, before a project is attached. */
type MergedRow = Omit<MergedPullRequest, "project" | "lastSyncedSha"> & {
	baseRef: string;
	kind: GitPullRequestKind;
};

/**
 * The pull request row `pullRequestId` with its repository and installation, or null when the row is
 * gone or is not merged.
 */
async function loadMergedRow(pullRequestId: string): Promise<MergedRow | null> {
	const [row] = await getServiceDb()
		.select({
			pullRequestId: gitPullRequests.id,
			number: gitPullRequests.number,
			state: gitPullRequests.state,
			kind: gitPullRequests.kind,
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
	const [owner, name] = row.fullName.split("/");
	return {
		pullRequestId: row.pullRequestId,
		number: row.number,
		kind: row.kind,
		baseRef: row.baseRef,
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
	};
}

/** `row` with its project attached, dropping the fields only the loaders read. */
function withProject(row: MergedRow, project: ManagedProject, lastSynced: string | null): MergedPullRequest {
	return {
		pullRequestId: row.pullRequestId,
		number: row.number,
		repoRowId: row.repoRowId,
		headSha: row.headSha,
		mergeSha: row.mergeSha,
		mergedAt: row.mergedAt,
		mergedById: row.mergedById,
		mergedByLogin: row.mergedByLogin,
		repo: row.repo,
		registrationId: row.registrationId,
		installationActive: row.installationActive,
		installedBy: row.installedBy,
		orgId: row.orgId,
		project,
		lastSyncedSha: lastSynced,
	};
}

/**
 * The merged pull request `pullRequestId` and the git-managed project it merged into, or null when the
 * row is gone, is not merged, or merged into a branch no project of the installation's org is managed
 * from.
 */
export async function loadMergedPullRequest(pullRequestId: string): Promise<MergedPullRequest | null> {
	const row = await loadMergedRow(pullRequestId);
	if (!row) return null;
	const project = await findManagedProject(row.repoRowId, row.baseRef);
	// A project bound to another org than the installation's is never this sync's to write.
	if (!project || project.orgId !== row.orgId) return null;
	return withProject(row, project, await lastSyncedSha(project.projectId));
}

/**
 * The merged PROPOSAL pull request `pullRequestId` of UI-managed project `projectId`, while that
 * project is switching to git (#8485): the project is still `ui`, its recorded target names the
 * pull request's repository and base branch, and both belong to the installation's org. Null in every
 * other case — a cancelled switch, a target moved since, a pull request of another kind.
 */
export async function loadSwitchMerge(pullRequestId: string, projectId: string): Promise<MergedPullRequest | null> {
	const row = await loadMergedRow(pullRequestId);
	if (!row || row.kind !== "proposal") return null;
	const [project] = await getServiceDb()
		.select({ orgId: projects.org_id, branch: projects.design_branch, path: projects.design_path })
		.from(projects)
		.where(
			and(
				eq(projects.id, projectId),
				eq(projects.management_mode, "ui"),
				eq(projects.design_repo_id, row.repoRowId),
				eq(projects.design_branch, row.baseRef),
			),
		)
		.limit(1);
	if (!project || project.orgId !== row.orgId || project.branch === null || project.path === null) return null;
	return withProject(
		row,
		{ projectId, orgId: project.orgId, designBranch: project.branch, designPath: project.path },
		null,
	);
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

/** A decided (or pending) deploy approval, with the facts that say whether a sync asked for it. */
export interface SyncApprovalFacts {
	approvalId: string;
	status: ApplyApproval["status"];
	operation: ApplyApproval["operation"];
	projectId: string;
	environmentId: string;
	planJobId: string;
	requesterUserId: string;
	requesterCredential: ApplyApproval["requester_credential"];
	consumed: boolean;
	/** The plan job's `idempotency_key` and owner: how a sync's own fallback PLAN is recognised. */
	planJobKey: string | null;
	planJobUserId: string | null;
}

/** Approval `approvalId` with its plan job's key and owner, or null when it is gone. */
export async function loadSyncApproval(approvalId: string): Promise<SyncApprovalFacts | null> {
	const [row] = await getServiceDb()
		.select({
			approvalId: applyApprovals.id,
			status: applyApprovals.status,
			operation: applyApprovals.operation,
			projectId: applyApprovals.project_id,
			environmentId: applyApprovals.environment_id,
			planJobId: applyApprovals.plan_job_id,
			requesterUserId: applyApprovals.requester_user_id,
			requesterCredential: applyApprovals.requester_credential,
			consumedAt: applyApprovals.consumed_at,
			planJobKey: jobs.idempotency_key,
			planJobUserId: jobs.user_id,
		})
		.from(applyApprovals)
		.leftJoin(jobs, eq(jobs.id, applyApprovals.plan_job_id))
		.where(eq(applyApprovals.id, approvalId))
		.limit(1);
	if (!row) return null;
	const { consumedAt, projectId, environmentId, planJobId, ...facts } = row;
	// A sync's approval is a deploy, which names its project, environment and plan; a row without
	// them (a project delete's, #8877) is not one a sync asked for.
	if (!projectId || !environmentId || !planJobId) return null;
	return { ...facts, projectId, environmentId, planJobId, consumed: consumedAt !== null || row.status === "consumed" };
}

/** Every attempt's key of merge commit `mergeSha` of pull request `pullRequestId`, as one predicate. */
export function anySyncAttempt(pullRequestId: string, mergeSha: string) {
	const stem = syncJobKeyStem(pullRequestId, mergeSha);
	return or(eq(jobs.idempotency_key, stem), like(jobs.idempotency_key, `${stem}:%`));
}

/**
 * The `design_file_result` metadata of the DESIGN_FILE job that synced pull request `pullRequestId`'s
 * merge commit `mergeSha` into project `projectId`, or null when there is no such job. With retries
 * (#8485) it is the newest attempt that succeeded: the one whose plan the sync committed.
 */
export async function syncDesignFileMetadata(pullRequestId: string, mergeSha: string, projectId: string): Promise<unknown> {
	const [row] = await getServiceDb()
		.select({ metadata: jobs.execution_metadata })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				eq(jobs.job_type, "DESIGN_FILE"),
				eq(jobs.status, "SUCCESS"),
				anySyncAttempt(pullRequestId, mergeSha),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	return row?.metadata ?? null;
}

/**
 * The project of sync job key `key`: the one the DESIGN_FILE job holding it was queued for, or null.
 * How the end of a switch's sync finds its project — the key names only the pull request and commit.
 */
export async function projectOfSyncJob(key: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ projectId: jobs.project_id })
		.from(jobs)
		.where(and(eq(jobs.job_type, "DESIGN_FILE"), eq(jobs.idempotency_key, key)))
		.limit(1);
	return row?.projectId ?? null;
}

/** A job the sync queued for one environment: its id and where it stands. */
export interface SyncJobState {
	id: string;
	status: Job["status"];
}

/** An approval the sync's actor requested for one environment's deploy. */
export interface SyncApprovalState {
	status: ApplyApproval["status"];
	consumed: boolean;
	/** True when a person decided it in a console session (not the merger, through the merge). */
	decidedInConsole: boolean;
}

/** What one environment's deploy after a merge stands at, read from the jobs and approvals. */
export interface SyncEnvironmentState {
	/** The fallback PLAN of the synced design, when one was queued. */
	plan: SyncJobState | null;
	/** The DEPLOY after the merge (either road), when one was queued. */
	deploy: SyncJobState | null;
	/** The newest approval of the fallback plan when there is one, else of the reviewed plan. */
	approval: SyncApprovalState | null;
}

/**
 * The state of each of `environmentIds` after merge commit `mergeSha` of project `projectId`: the jobs
 * the sync's actor `actorUserId` queued under the merge's approval keys, and the newest deploy approval
 * that actor requested for the fallback plan (or, without one, for `reviewedPlanJobIds`' plan).
 */
export async function syncEnvironmentStates(input: {
	projectId: string;
	actorUserId: string;
	mergeSha: string;
	environmentIds: readonly string[];
	reviewedPlanJobIds: ReadonlyMap<string, string>;
}): Promise<Map<string, SyncEnvironmentState>> {
	const keyOwner = new Map<string, { environmentId: string; kind: "plan" | "deploy" }>();
	for (const environmentId of input.environmentIds) {
		keyOwner.set(syncPlanStoredKey(input.mergeSha, environmentId), { environmentId, kind: "plan" });
		keyOwner.set(syncDeployStoredKey(input.mergeSha, environmentId), { environmentId, kind: "deploy" });
	}
	const states = new Map<string, SyncEnvironmentState>(
		input.environmentIds.map((id) => [id, { plan: null, deploy: null, approval: null }]),
	);
	if (keyOwner.size === 0) return states;
	const db = getServiceDb();
	const jobRows = await db
		.select({ id: jobs.id, status: jobs.status, key: jobs.idempotency_key })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, input.projectId),
				eq(jobs.user_id, input.actorUserId),
				inArray(jobs.idempotency_key, [...keyOwner.keys()]),
			),
		);
	for (const row of jobRows) {
		const owner = row.key ? keyOwner.get(row.key) : undefined;
		const state = owner ? states.get(owner.environmentId) : undefined;
		if (!owner || !state) continue;
		state[owner.kind] = { id: row.id, status: row.status };
	}
	// The plan each environment's approval was asked for: the fallback's when it ran, else the reviewed one.
	const approvalPlan = new Map<string, string>();
	for (const [environmentId, state] of states) {
		const planJobId = state.plan?.id ?? input.reviewedPlanJobIds.get(environmentId);
		if (planJobId) approvalPlan.set(planJobId, environmentId);
	}
	if (approvalPlan.size === 0) return states;
	const approvalRows = await db
		.select({
			planJobId: applyApprovals.plan_job_id,
			status: applyApprovals.status,
			consumedAt: applyApprovals.consumed_at,
			approverSessionId: applyApprovals.approver_session_id,
		})
		.from(applyApprovals)
		.where(
			and(
				eq(applyApprovals.project_id, input.projectId),
				eq(applyApprovals.operation, "deploy"),
				eq(applyApprovals.requester_user_id, input.actorUserId),
				eq(applyApprovals.requester_credential, "cli_session"),
				inArray(applyApprovals.plan_job_id, [...approvalPlan.keys()]),
			),
		)
		.orderBy(desc(applyApprovals.created_at));
	for (const row of approvalRows) {
		// Every row matched `plan_job_id IN (…)`, so it names a plan; the check narrows the type.
		const environmentId = row.planJobId ? approvalPlan.get(row.planJobId) : undefined;
		const state = environmentId ? states.get(environmentId) : undefined;
		// Newest first: the first row of each plan is its current request.
		if (!state || state.approval) continue;
		state.approval = {
			status: row.status,
			consumed: row.consumedAt !== null || row.status === "consumed",
			decidedInConsole: row.approverSessionId !== null,
		};
	}
	return states;
}
