// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE CHANGE PULL REQUEST: in a git-managed project, staged canvas, agent and CLI edits become a pull
// request against `alethia.yaml` (spec git-app-pr-loop.md §4.3, decision M18, GIT-G9).
//
//   request (app/server/actions/git/change-pr.ts, as a person with `edit` on the project)
//     → the project is git-managed, its design repository is live, and it has synced at least once
//     → the staged rows (`project_changes`, accepted by the management-mode gate, GIT-G7) are laid
//       over the stored design's reads (overlay.ts) and frozen into a DESIGN_FILE `render` job,
//       keyed `git-change:<project>:<last_synced_sha>:<digest>` (keys.ts)
//   the job ends (job-status route)
//     → the rendered file is committed to `alethia/change-<project>-<synced sha>` and the pull request
//       opened into the design branch — or the open one updated, so a second edit updates the same
//       pull request — as the App, with a `propose` token for that one repository
//     → the outcome is recorded on the render job (`execution_metadata.change_pull_request`), which is
//       what readChangePullRequestState answers the board with (GIT-G7b).
//
// What it NEVER does:
//   - write a component table. The staged rows stay staged; the only writer of a git-managed project's
//     components is the sync after the merge (lib/management-mode/gate.ts).
//   - overwrite a design file it did not render from. The stored design IS the file at
//     `last_synced_sha`, so that file's blob is the commit's precondition: when the design branch holds
//     anything else (a push not yet synced, a sync since the render), nothing is written and the
//     outcome is `base_moved`. Reconciling that is GIT-G9b's (lib/git/change-conflict/**), which sets
//     the other conflict statuses declared here.
//   - queue anything but a DESIGN_FILE render, through the loop's one job insert
//     (lib/git/pr-loop/design-file-job.ts, `never` in the job-insert census): it applies nothing.
//
// The commit and the pull request go through the proposal path's plumbing — `mintPullRequestLoopToken`
// and `githubProposeHost(...).openChangeRequest` — called, not copied.

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, jobs, projectChanges, projects } from "@/lib/db/schema";
import type { FetchLike } from "@/lib/git/github-app/api";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { insertDesignFileJob } from "@/lib/git/pr-loop/design-file-job";
import { githubProposeHost, type ProposalHost } from "@/lib/git/pr-loop/github-host";
import { upsertPullRequest } from "@/lib/git/pr-loop/store";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { type DesignFileInputs, packDesignFileSnapshot, readDesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { log } from "@/lib/observability/log";
import { changeBranch, changeJobKey, changeJobKeyProjectPrefix, changeJobKeyStem, parseChangeJobKey } from "./keys";
import { overlayStagedChanges, type StagedRow, stagedDigest } from "./overlay";

/** Why a change pull request was not started, or not opened. Closed: a client branches on it. */
export const CHANGE_PULL_REQUEST_REFUSALS = [
	/** The project does not exist, or the actor may not see it. */
	"not_found",
	/** The project is UI-managed: its staged rows are applied, not proposed. */
	"not_git_managed",
	/** The design repository is gone, or its installation is not active. */
	"repository_not_available",
	/** The project has never synced its file, so there is no rendered-from file to change. */
	"not_synced",
	/** Nothing is staged. */
	"nothing_staged",
	/** A staged row is of a kind the design file has no section for. */
	"unsupported_component",
	/** A staged row targets an environment the project no longer has. */
	"unknown_environment",
	/** A staged row of a named kind carries no name. */
	"invalid_staged_row",
	/** The design file moved since the stored design was synced from it. See {@link ChangeConflictStatus}. */
	"base_moved",
	/** The render job failed, or posted no file. */
	"render_failed",
	/** GitHub could not be reached, refused the token, or refused the commit for another reason. */
	"github_unavailable",
] as const;

/** One of {@link CHANGE_PULL_REQUEST_REFUSALS}. */
export type ChangePullRequestRefusal = (typeof CHANGE_PULL_REQUEST_REFUSALS)[number];

/**
 * Where a change pull request stands against the design file it changes. GIT-G9 sets `none` and
 * `base_moved`; the rest are DECLARED here for GIT-G9b (#6884), which resolves a moved base:
 *
 *   - `none`               — the change was rendered from the file the design branch holds.
 *   - `base_moved`         — the design branch's file is not the one the change was rendered from;
 *                            nothing was written.
 *   - `component_conflict` — (G9b) the change and the moved file change the same component; the
 *                            staged rows are kept and nothing is overwritten.
 *   - `target_moved`       — (G9b) the project's design path or branch changed; not followed silently.
 */
export const CHANGE_CONFLICT_STATUSES = ["none", "base_moved", "component_conflict", "target_moved"] as const;

/** One of {@link CHANGE_CONFLICT_STATUSES}. */
export type ChangeConflictStatus = (typeof CHANGE_CONFLICT_STATUSES)[number];

/** What one render's end came to, as recorded on the render job. */
const changeOutcomeSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("opened"),
		number: z.number().int().positive(),
		url: z.string(),
		branch: z.string(),
		head_sha: z.string(),
		created: z.boolean(),
		conflict: z.enum(CHANGE_CONFLICT_STATUSES),
	}),
	z.object({
		status: z.literal("refused"),
		reason: z.enum(CHANGE_PULL_REQUEST_REFUSALS),
		conflict: z.enum(CHANGE_CONFLICT_STATUSES),
	}),
]);

/** What one render's end came to: the pull request opened or updated, or why not. */
export type ChangeOutcome = z.infer<typeof changeOutcomeSchema>;

/** The `execution_metadata` key the outcome is recorded under. */
const OUTCOME_KEY = "change_pull_request";

/** The outcome recorded in a render job's `execution_metadata`, or null when none (yet) is. */
export function readChangeOutcome(executionMetadata: unknown): ChangeOutcome | null {
	if (typeof executionMetadata !== "object" || executionMetadata === null) return null;
	if (!(OUTCOME_KEY in executionMetadata)) return null;
	const parsed = changeOutcomeSchema.safeParse(executionMetadata[OUTCOME_KEY]);
	return parsed.success ? parsed.data : null;
}

/** A refused outcome, with the conflict status the reason implies. */
function refused(reason: ChangePullRequestRefusal): ChangeOutcome {
	return { status: "refused", reason, conflict: reason === "base_moved" ? "base_moved" : "none" };
}

// ── starting ────────────────────────────────────────────────────────────────────────────────

/** What a start needs to know about the project. */
interface StartTarget {
	lastSyncedSha: string;
}

/** The latest render attempt of one staged state. */
interface Attempt {
	jobId: string;
	status: string;
	outcome: ChangeOutcome | null;
}

/** What {@link startChangePullRequest} came to. */
export type ChangeStart =
	| { ok: true; jobId: string; branch: string; created: boolean }
	| { ok: false; reason: ChangePullRequestRefusal; kinds?: string[] };

/**
 * Where the project stands for a change pull request, read as `actor`: its sync commit, or the
 * refusal. The repository must be a live repository of an ACTIVE installation of the project's org.
 */
async function readStartTarget(actor: Actor, projectId: string): Promise<StartTarget | ChangePullRequestRefusal> {
	return withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({
				mode: projects.management_mode,
				lastSyncedSha: projects.last_synced_sha,
				orgId: projects.org_id,
				repoId: gitInstallationRepos.id,
				removedAt: gitInstallationRepos.removed_at,
				installationStatus: gitInstallations.status,
				installationOrgId: gitInstallations.org_id,
			})
			.from(projects)
			.leftJoin(gitInstallationRepos, eq(gitInstallationRepos.id, projects.design_repo_id))
			.leftJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
			.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId)))
			.limit(1);
		if (!row) return "not_found";
		if (row.mode !== "git") return "not_git_managed";
		if (
			row.repoId === null ||
			row.removedAt !== null ||
			row.installationStatus !== "active" ||
			row.installationOrgId !== row.orgId
		) {
			return "repository_not_available";
		}
		if (row.lastSyncedSha === null) return "not_synced";
		return { lastSyncedSha: row.lastSyncedSha };
	});
}

/** Every staged row of `projectId`, every environment, read as `actor`. */
async function readStagedRows(actor: Actor, projectId: string): Promise<StagedRow[]> {
	return withActorScope(actor, (tx) =>
		tx
			.select({
				environment_id: projectChanges.environment_id,
				component_type: projectChanges.component_type,
				op: projectChanges.op,
				payload: projectChanges.payload,
			})
			.from(projectChanges)
			.where(eq(projectChanges.project_id, projectId)),
	);
}

/** The latest render job of `projectId` whose key starts with `stem`, read as `actor`. */
async function latestAttempt(actor: Actor, projectId: string, stem: string): Promise<Attempt | null> {
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select({ id: jobs.id, status: jobs.status, executionMetadata: jobs.execution_metadata })
			.from(jobs)
			.where(
				and(
					eq(jobs.org_id, actor.orgId),
					eq(jobs.project_id, projectId),
					eq(jobs.job_type, "DESIGN_FILE"),
					sql`starts_with(${jobs.idempotency_key}, ${stem})`,
				),
			)
			.orderBy(desc(jobs.created_at))
			.limit(1),
	);
	if (!row) return null;
	return { jobId: row.id, status: row.status, outcome: readChangeOutcome(row.executionMetadata) };
}

/** The collaborators of {@link startChangePullRequest}, replaceable in tests. */
export interface ChangeStartDeps {
	readStartTarget: (actor: Actor, projectId: string) => Promise<StartTarget | ChangePullRequestRefusal>;
	readStagedRows: (actor: Actor, projectId: string) => Promise<StagedRow[]>;
	readInputs: (actor: Actor, projectId: string) => Promise<DesignFileInputs | null>;
	pack: (inputs: DesignFileInputs) => Promise<Record<string, unknown>>;
	latestAttempt: (actor: Actor, projectId: string, stem: string) => Promise<Attempt | null>;
	insertJob: (actor: Actor, projectId: string, snapshot: Record<string, unknown>, key: string) => Promise<{ jobId: string; created: boolean }>;
}

const defaultStartDeps: ChangeStartDeps = {
	readStartTarget,
	readStagedRows,
	readInputs: readDesignFileInputs,
	pack: async (inputs) => ({ ...(await packDesignFileSnapshot({ mode: "render", all: true }, inputs)) }),
	latestAttempt,
	insertJob: insertDesignFileJob,
};

/**
 * True when a new attempt must be queued rather than the latest one reused: the latest render failed
 * or was cancelled, or its pull request could not be opened. An attempt in flight, or one that opened
 * its pull request, is the answer for the same staged state on the same base.
 */
function needsNewAttempt(attempt: Attempt): boolean {
	if (attempt.status === "FAILED" || attempt.status === "CANCELLED") return true;
	return attempt.outcome?.status === "refused";
}

/**
 * Starts the change pull request of git-managed project `projectId` as `actor` (whom the caller has
 * authorized for `edit`): renders the stored design with every staged row laid over it, in a
 * DESIGN_FILE job whose end commits the file and opens or updates the pull request. The same staged
 * state on the same synced commit is rendered once; asking again answers with that job.
 */
export async function startChangePullRequest(
	actor: Actor,
	projectId: string,
	now: number = Date.now(),
	deps: ChangeStartDeps = defaultStartDeps,
): Promise<ChangeStart> {
	const target = await deps.readStartTarget(actor, projectId);
	if (typeof target === "string") return { ok: false, reason: target };
	const rows = await deps.readStagedRows(actor, projectId);
	if (rows.length === 0) return { ok: false, reason: "nothing_staged" };

	const branch = changeBranch(projectId, target.lastSyncedSha);
	const digest = stagedDigest(target.lastSyncedSha, rows);
	const stem = changeJobKeyStem(projectId, target.lastSyncedSha, digest);
	const latest = await deps.latestAttempt(actor, projectId, stem);
	if (latest && !needsNewAttempt(latest)) return { ok: true, jobId: latest.jobId, branch, created: false };

	const inputs = await deps.readInputs(actor, projectId);
	if (!inputs) return { ok: false, reason: "not_found" };
	const overlaid = overlayStagedChanges(inputs, rows);
	if (!overlaid.ok) {
		return overlaid.kinds.length > 0
			? { ok: false, reason: overlaid.reason, kinds: overlaid.kinds }
			: { ok: false, reason: overlaid.reason };
	}
	const snapshot = await deps.pack(overlaid.inputs);
	const key = latest ? changeJobKey(projectId, target.lastSyncedSha, digest, now) : stem;
	const job = await deps.insertJob(actor, projectId, snapshot, key);
	return { ok: true, jobId: job.jobId, branch, created: job.created };
}

// ── the render's end ────────────────────────────────────────────────────────────────────────

/** A render result, as the DESIGN_FILE job posts it in `execution_metadata.design_file_result`. */
const renderResultSchema = z.object({
	mode: z.literal("render"),
	project: z.string(),
	file: z.string().min(1),
});

/** What the end needs about the project and where its file lives. */
interface ChangeTarget {
	projectName: string;
	branch: string;
	path: string;
	lastSyncedSha: string | null;
	repoRowId: string;
	repo: GitRepoRef;
	registrationId: string | null;
}

/**
 * The design target of git-managed project `projectId`, when it names a live repository of an active
 * installation bound to the project's own org; the refusal otherwise. Service role: this runs from the
 * job-status route, and the org match is in the query.
 */
async function readChangeTarget(projectId: string): Promise<ChangeTarget | ChangePullRequestRefusal> {
	const [row] = await getServiceDb()
		.select({
			mode: projects.management_mode,
			projectName: projects.project_name,
			branch: projects.design_branch,
			path: projects.design_path,
			lastSyncedSha: projects.last_synced_sha,
			repoRowId: gitInstallationRepos.id,
			fullName: gitInstallationRepos.full_name,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			installationId: gitInstallations.installation_id,
			registrationId: gitInstallations.registration_id,
		})
		.from(projects)
		.leftJoin(gitInstallationRepos, and(eq(gitInstallationRepos.id, projects.design_repo_id), isNull(gitInstallationRepos.removed_at)))
		.leftJoin(
			gitInstallations,
			and(
				eq(gitInstallations.id, gitInstallationRepos.git_installation_id),
				eq(gitInstallations.org_id, projects.org_id),
				eq(gitInstallations.status, "active"),
			),
		)
		.where(eq(projects.id, projectId))
		.limit(1);
	if (!row) return "not_found";
	if (row.mode !== "git") return "not_git_managed";
	if (
		row.branch === null ||
		row.path === null ||
		row.repoRowId === null ||
		row.fullName === null ||
		row.providerRepoId === null ||
		row.installationId === null
	) {
		return "repository_not_available";
	}
	const [owner, name] = row.fullName.split("/");
	return {
		projectName: row.projectName,
		branch: row.branch,
		path: row.path,
		lastSyncedSha: row.lastSyncedSha,
		repoRowId: row.repoRowId,
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
	};
}

/** A `propose` host for `repo`, or null (and logged) when no token could be minted. */
async function proposeHostFor(app: GitHubAppCredentials, repo: GitRepoRef, fetchImpl?: FetchLike): Promise<ProposalHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "propose" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[change-pr] minting a change token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubProposeHost(app.apiBaseUrl, minted.value.token, fetchImpl);
}

/** Records `outcome` on render job `jobId`, beside what the runner posted. */
async function recordOutcome(jobId: string, outcome: ChangeOutcome): Promise<void> {
	await getServiceDb()
		.update(jobs)
		.set({
			execution_metadata: sql`coalesce(${jobs.execution_metadata}, '{}'::jsonb) || jsonb_build_object(${OUTCOME_KEY}::text, ${JSON.stringify(outcome)}::jsonb)`,
		})
		.where(eq(jobs.id, jobId));
}

/** The collaborators of {@link advanceAfterChangeRender}, replaceable in tests. */
export interface ChangeEndDeps {
	readChangeTarget: (projectId: string) => Promise<ChangeTarget | ChangePullRequestRefusal>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<ProposalHost | null>;
	upsertPullRequest: typeof upsertPullRequest;
	recordOutcome: (jobId: string, outcome: ChangeOutcome) => Promise<void>;
}

const defaultEndDeps: ChangeEndDeps = {
	readChangeTarget,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => proposeHostFor(app, repo),
	upsertPullRequest,
	recordOutcome,
};

/** The fields of an ended job the end reads. */
interface ChangeJobFields {
	job_type: string;
	idempotency_key: string | null;
	execution_metadata: unknown;
}

/** The pull request body: what the file is and what merging it does, nothing from the repository. */
function changeBody(target: ChangeTarget, baseSha: string): string {
	return [
		`This pull request changes \`${target.path}\` with the changes staged in Alethia for ${target.projectName}.`,
		"",
		`The file is the design Alethia holds, synced from ${baseSha.slice(0, 12)}, with the staged changes laid over it. The Alethia plan check on this pull request shows what they change.`,
		"",
		"Staging again in the console updates this pull request. When it merges, the sync that follows records the new design. A component the file stops declaring is not removed by the sync.",
	].join("\n");
}

/**
 * Opens or updates the change pull request after its render job ended, and records the outcome on
 * the job. A job that is not a change render changes nothing and answers null. The file is committed
 * only when the design branch still holds the file the stored design was synced from — otherwise the
 * outcome is `base_moved` and nothing is written.
 */
export async function advanceAfterChangeRender(
	jobId: string,
	job: ChangeJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: ChangeEndDeps = defaultEndDeps,
): Promise<ChangeOutcome | null> {
	if (job.job_type !== "DESIGN_FILE") return null;
	const key = parseChangeJobKey(job.idempotency_key);
	if (!key) return null;
	const outcome = await openChange(key.projectId, key.baseSha, job, status, deps);
	await deps.recordOutcome(jobId, outcome);
	return outcome;
}

/** The body of {@link advanceAfterChangeRender}: everything but recording the outcome. */
async function openChange(
	projectId: string,
	baseSha: string,
	job: ChangeJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: ChangeEndDeps,
): Promise<ChangeOutcome> {
	if (status !== "SUCCESS") return refused("render_failed");
	const meta = job.execution_metadata;
	const rendered =
		typeof meta === "object" && meta !== null && "design_file_result" in meta
			? renderResultSchema.safeParse(meta.design_file_result)
			: null;
	if (!rendered?.success) return refused("render_failed");

	const target = await deps.readChangeTarget(projectId);
	if (typeof target === "string") return refused(target);
	// The project synced since the render was asked for: the stored design the file was rendered
	// from is no longer the design, and committing it would undo whatever that sync brought in.
	if (target.lastSyncedSha !== baseSha) return refused("base_moved");

	const app = await deps.loadApp(target.registrationId);
	if (!app) return refused("github_unavailable");
	const host = await deps.host(app, target.repo);
	if (!host) return refused("github_unavailable");

	// The precondition: the file the stored design was synced from, by blob. The design branch must
	// still hold exactly it, or nothing is written.
	const synced = await host.readFile({ repo: target.repo, path: target.path, ref: baseSha });
	if (!synced.ok) return refused("github_unavailable");

	const branch = changeBranch(projectId, baseSha);
	const opened = await host.openChangeRequest({
		repo: target.repo,
		baseBranch: target.branch,
		headBranch: branch,
		title: `Change ${target.projectName}: update ${target.path}`,
		body: changeBody(target, baseSha),
		commitMessage: `chore(alethia): update ${target.path}`,
		files: [{ path: target.path, content: rendered.data.file, expectedBlobSha: synced.value?.blobSha ?? null }],
	});
	if (!opened.ok) {
		if (opened.reason === "conflict") return refused("base_moved");
		log.warn("[change-pr] opening the change pull request failed", { reason: opened.reason, projectId });
		return refused("github_unavailable");
	}
	await deps.upsertPullRequest({
		repoRowId: target.repoRowId,
		number: opened.value.number,
		headSha: opened.value.headSha,
		headRef: branch,
		baseRef: target.branch,
		state: "open",
		isFork: false,
		authorId: null,
		authorLogin: null,
		mergedById: null,
		mergedByLogin: null,
		mergeCommitSha: null,
		mergedAt: null,
	});
	return {
		status: "opened",
		number: opened.value.number,
		url: opened.value.url,
		branch,
		head_sha: opened.value.headSha,
		created: opened.value.created,
		conflict: "none",
	};
}

// ── reading where it stands ─────────────────────────────────────────────────────────────────

/** Where a project's latest change pull request stands, for the board (GIT-G7b). */
export type ChangePullRequestState =
	| { phase: "none" }
	| { phase: "rendering"; jobId: string }
	| ({ phase: "done"; jobId: string } & ChangeOutcome);

/**
 * Where the latest change pull request of `projectId` stands, read as `actor`: none asked for, its
 * render still running, or what its end came to — the pull request and its conflict status, or why
 * it was not opened.
 */
export async function readChangePullRequestState(actor: Actor, projectId: string): Promise<ChangePullRequestState> {
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select({ id: jobs.id, status: jobs.status, executionMetadata: jobs.execution_metadata })
			.from(jobs)
			.where(
				and(
					eq(jobs.org_id, actor.orgId),
					eq(jobs.project_id, projectId),
					eq(jobs.job_type, "DESIGN_FILE"),
					sql`starts_with(${jobs.idempotency_key}, ${changeJobKeyProjectPrefix(projectId)})`,
				),
			)
			.orderBy(desc(jobs.created_at))
			.limit(1),
	);
	if (!row) return { phase: "none" };
	const outcome = readChangeOutcome(row.executionMetadata);
	if (outcome) return { phase: "done", jobId: row.id, ...outcome };
	if (row.status === "FAILED" || row.status === "CANCELLED") {
		return { phase: "done", jobId: row.id, ...refused("render_failed") };
	}
	return { phase: "rendering", jobId: row.id };
}
