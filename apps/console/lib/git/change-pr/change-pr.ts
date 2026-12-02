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
//     outcome is `base_moved`.
//   - follow a moved target. While a change pull request is open on one repository, branch and path,
//     a render for another is refused `target_moved` (GIT-G9b).
//
// WHEN THE FILE MOVED (GIT-G9b, lib/git/change-conflict/**). A sync after the change was opened makes
// its branch stale. The reconcile that follows a sync either re-renders the staged rows over the new
// synced design — and this end then moves the SAME branch onto the design branch's head and commits
// there, so the same pull request is updated — or marks the pull request `component_conflict`, naming
// the components both changed, and writes nothing. A start is refused while that conflict stands and
// the staged rows of those components are as they were. The outcomes live in outcome.ts.
//   - queue anything but a DESIGN_FILE render, through the loop's one job insert
//     (lib/git/pr-loop/design-file-job.ts, `never` in the job-insert census): it applies nothing.
//
// The commit and the pull request go through the proposal path's plumbing — `mintPullRequestLoopToken`
// and `githubProposeHost(...).openChangeRequest` — called, not copied.

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, gitPullRequests, jobs, projectChanges, projects } from "@/lib/db/schema";
import { type ChangeHost, githubChangeHost } from "@/lib/git/change-conflict/branch";
import { conflictRowsDigest } from "@/lib/git/change-conflict/identity";
import type { FetchLike } from "@/lib/git/github-app/api";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { insertDesignFileJob } from "@/lib/git/pr-loop/design-file-job";
import {
	agentBodyMarker,
	agentTrailer,
	describeAttribution,
	type PullRequestAttribution,
	type PullRequestOpenedVia,
	parseRequestedVia,
	type RequestedVia,
} from "@/lib/git/pr-loop/opened-via";
import { upsertPullRequest } from "@/lib/git/pr-loop/store";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { type DesignFileInputs, packDesignFileSnapshot, readDesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { log } from "@/lib/observability/log";
import {
	type ChangeKind,
	changeBranch,
	changeJobKey,
	changeJobKeyProjectPrefix,
	changeJobKeyStem,
	parseChangeJobKeyOfAnyKind,
} from "./keys";
import { type ChangeHistory, type OpenChange, type OpenChangeTarget, readOpenChange } from "./open-change";
import {
	type ChangeOutcome,
	type ChangePullRequestRefusal,
	OUTCOME_KEY,
	readChangeOutcome,
	refused,
	type TargetPart,
} from "./outcome";
import { overlayStagedChanges, type StagedRow, stagedDigest } from "./overlay";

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

/**
 * Which surface asked for a change pull request, when it was not the console's board: the CLI
 * (`alethia changes open-pr`), or an MCP client, named by its OAuth client id. Absent means the board.
 */
export type OpenedVia = RequestedVia;

/**
 * Who asked, beyond the actor (#8482). The start records it on the render job (`jobs.requested_via`);
 * the render's end copies it onto the pull request row as `opened_via`, with the actor as the person it
 * acted for, and marks a CLI or MCP commit and body (lib/git/pr-loop/opened-via.ts). Display only —
 * never an authorization input: the actor's `edit` permission is what the caller checked.
 */
export interface ChangeOrigin {
	openedVia?: OpenedVia;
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
	insertJob: (
		actor: Actor,
		projectId: string,
		snapshot: Record<string, unknown>,
		key: string,
		requestedVia?: RequestedVia | null,
	) => Promise<{ jobId: string; created: boolean }>;
	readOpenChange: (actor: Actor, projectId: string) => Promise<ChangeHistory>;
}

export const defaultStartDeps: ChangeStartDeps = {
	readStartTarget,
	readStagedRows,
	readInputs: readDesignFileInputs,
	pack: async (inputs) => ({ ...(await packDesignFileSnapshot({ mode: "render", all: true }, inputs)) }),
	latestAttempt,
	insertJob: insertDesignFileJob,
	readOpenChange: (actor, projectId) => readOpenChange(projectId, actor.orgId),
};

/**
 * Why the open change pull request `open` stops a new start, or null when it does not: it is marked
 * `target_moved`, or `component_conflict` while the staged rows of the conflicting components are
 * exactly as they were when the conflict was found. Re-staging (or discarding) those rows is the
 * person's answer to the conflict, and lifts it.
 */
function openChangeBlock(open: OpenChange | null, rows: readonly StagedRow[]): { reason: ChangePullRequestRefusal; kinds: string[] } | null {
	if (!open) return null;
	const { outcome } = open;
	if (outcome.conflict === "target_moved") return { reason: "target_moved", kinds: outcome.moved ?? [] };
	if (outcome.conflict !== "component_conflict") return null;
	const keys = outcome.conflict_keys ?? [];
	if (outcome.conflict_rows !== undefined && conflictRowsDigest(rows, keys) !== outcome.conflict_rows) return null;
	return { reason: "component_conflict", kinds: outcome.conflicts ?? [] };
}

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
 *
 * `kind` `rescan` (GIT-G12, lib/git/rescan/**) renders the rows `deps.readStagedRows` answers — a
 * re-scan's proposal, not the person's staged edits — under its own keys and branch. The open change
 * pull request's conflict state (G9b) belongs to the person's edits, so it does not stop a re-scan.
 *
 * `origin` says which surface asked (the CLI or an MCP client); see {@link ChangeOrigin}.
 */
export async function startChangePullRequest(
	actor: Actor,
	projectId: string,
	now: number = Date.now(),
	deps: ChangeStartDeps = defaultStartDeps,
	kind: ChangeKind = "change",
	origin: ChangeOrigin = {},
): Promise<ChangeStart> {
	const target = await deps.readStartTarget(actor, projectId);
	if (typeof target === "string") return { ok: false, reason: target };
	const rows = await deps.readStagedRows(actor, projectId);
	if (rows.length === 0) return { ok: false, reason: "nothing_staged" };
	if (kind === "change") {
		const blocked = openChangeBlock((await deps.readOpenChange(actor, projectId)).open, rows);
		if (blocked) return { ok: false, reason: blocked.reason, kinds: blocked.kinds };
	}

	const branch = changeBranch(projectId, target.lastSyncedSha, kind);
	const digest = stagedDigest(target.lastSyncedSha, rows);
	const stem = changeJobKeyStem(projectId, target.lastSyncedSha, digest, kind);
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
	const key = latest ? changeJobKey(projectId, target.lastSyncedSha, digest, now, kind) : stem;
	// A re-scan is the loop's, not a person's surface: only a change carries the requester's surface.
	const job = await deps.insertJob(actor, projectId, snapshot, key, kind === "change" ? (origin.openedVia ?? null) : null);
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
export interface ChangeTarget {
	orgId: string | null;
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
export async function readChangeTarget(projectId: string): Promise<ChangeTarget | ChangePullRequestRefusal> {
	const [row] = await getServiceDb()
		.select({
			mode: projects.management_mode,
			orgId: projects.org_id,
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
		orgId: row.orgId,
		projectName: row.projectName,
		branch: row.branch,
		path: row.path,
		lastSyncedSha: row.lastSyncedSha,
		repoRowId: row.repoRowId,
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
	};
}

/** A change host for `repo` with a `propose` token, or null (and logged) when no token could be minted. */
export async function changeHostFor(app: GitHubAppCredentials, repo: GitRepoRef, fetchImpl?: FetchLike): Promise<ChangeHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "propose" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[change-pr] minting a change token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubChangeHost(app.apiBaseUrl, minted.value.token, fetchImpl);
}

/** Records `outcome` on render job `jobId`, beside what the runner posted (replacing an earlier one). */
export async function recordOutcome(jobId: string, outcome: ChangeOutcome): Promise<void> {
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
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<ChangeHost | null>;
	upsertPullRequest: typeof upsertPullRequest;
	recordOutcome: (jobId: string, outcome: ChangeOutcome) => Promise<void>;
	/** The project's open change pull request, not counting render `excludeJobId`. */
	readOpenChange: (projectId: string, excludeJobId: string) => Promise<ChangeHistory>;
	/** The surface that asked for render `jobId` (`jobs.requested_via`); left out, the board. */
	readRequestedVia?: (jobId: string) => Promise<RequestedVia | null>;
}

/** The surface recorded on render job `jobId`, or null for the board. Service role. */
async function readRequestedVia(jobId: string): Promise<RequestedVia | null> {
	const [row] = await getServiceDb()
		.select({ requestedVia: jobs.requested_via })
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	return parseRequestedVia(row?.requestedVia);
}

const defaultEndDeps: ChangeEndDeps = {
	readChangeTarget,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => changeHostFor(app, repo),
	upsertPullRequest,
	recordOutcome,
	readOpenChange: (projectId, excludeJobId) => readOpenChange(projectId, null, excludeJobId),
	readRequestedVia,
};

/** The parts of `before` that `after` no longer matches. A path recorded before G9b is not compared. */
export function movedTargetParts(before: OpenChangeTarget, after: { repoRowId: string; branch: string; path: string }): TargetPart[] {
	const moved: TargetPart[] = [];
	if (before.repoRowId !== after.repoRowId) moved.push("repository");
	if (before.branch !== after.branch) moved.push("branch");
	if (before.path !== null && before.path !== after.path) moved.push("path");
	return moved;
}

/** The fields of an ended job the end reads. */
interface ChangeJobFields {
	job_type: string;
	idempotency_key: string | null;
	execution_metadata: unknown;
	/** The person who asked for the render: whom the pull request is recorded as opened for. */
	user_id?: string | null;
}

/**
 * How a change render's pull request is recorded as opened (#8482): a re-scan is `rescan` and acted
 * for nobody; a change is the surface that asked (`board` when none was recorded), for the person who
 * asked. Display only — never an authorization input.
 */
export function changeOrigin(
	kind: ChangeKind,
	requestedVia: RequestedVia | null,
	userId: string | null,
): { openedVia: PullRequestOpenedVia; openedForUserId: string | null } {
	if (kind === "rescan") return { openedVia: "rescan", openedForUserId: null };
	return { openedVia: requestedVia ?? "board", openedForUserId: userId };
}

/** `text` with the agent marker for `via` appended, as a git trailer block; unchanged for the board. */
function withTrailer(text: string, via: RequestedVia | null): string {
	return via ? `${text}\n\n${agentTrailer(via)}` : text;
}

/** `body` with the hidden agent marker for `via` appended; unchanged for the board. */
function withBodyMarker(body: string, via: RequestedVia | null): string {
	return via ? `${body}\n\n${agentBodyMarker(via)}` : body;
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

/** A re-scan pull request's body: what the file is, what merging it does, nothing from the repository. */
function rescanBody(target: ChangeTarget, baseSha: string): string {
	return [
		`This pull request changes \`${target.path}\` with what Alethia found when it scanned the source repository of ${target.projectName} again after a push.`,
		"",
		`The file is the design Alethia holds, synced from ${baseSha.slice(0, 12)}, with the components the new scan needs added to it. A component the design already has is not changed. The Alethia plan check on this pull request shows what they change.`,
		"",
		"The next push that changes what the scan finds updates this pull request. When it merges, the sync that follows records the new design.",
	].join("\n");
}

/**
 * Moves the project's re-scan branch onto the design branch's head before a re-scan commits, so an
 * earlier re-scan's commits never stack under the new file. Only once that head holds exactly the file
 * the render started from (`syncedBlob`). A branch that does not exist yet is created by the commit.
 * Null when the commit may go ahead; the refusal otherwise.
 */
async function moveRescanBranch(
	host: ChangeHost,
	target: ChangeTarget,
	projectId: string,
	syncedBlob: string | null,
): Promise<ChangeOutcome | null> {
	const head = await host.readFile({ repo: target.repo, path: target.path, ref: target.branch });
	if (!head.ok) return refused("github_unavailable");
	if ((head.value?.blobSha ?? null) !== syncedBlob) return refused("base_moved");
	const reset = await host.resetBranch({ repo: target.repo, branch: changeBranch(projectId, "", "rescan"), toBranch: target.branch });
	// `not_found` / `conflict` is a branch GitHub does not have yet: openChangeRequest creates it.
	if (reset.ok || reset.reason === "not_found" || reset.reason === "conflict") return null;
	log.warn("[change-pr] moving the re-scan branch onto the design branch failed", { reason: reset.reason, projectId });
	return refused("github_unavailable");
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
	const key = parseChangeJobKeyOfAnyKind(job.idempotency_key);
	if (!key) return null;
	const outcome = await openChange(jobId, key.projectId, key.baseSha, job, status, deps, key.kind);
	await deps.recordOutcome(jobId, outcome);
	return outcome;
}

/** The body of {@link advanceAfterChangeRender}: everything but recording the outcome. */
async function openChange(
	jobId: string,
	projectId: string,
	baseSha: string,
	job: ChangeJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: ChangeEndDeps,
	kind: ChangeKind,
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
	const syncedBlob = synced.value?.blobSha ?? null;

	if (kind === "rescan") {
		const moved = await moveRescanBranch(host, target, projectId, syncedBlob);
		if (moved) return moved;
	}

	// An open change pull request is carried forward: its branch is the one written, so an edit after a
	// sync updates the same pull request. One open on another target is never followed (G9b). A
	// re-scan writes its own branch, never the person's.
	const prior = kind === "change" ? (await deps.readOpenChange(projectId, jobId)).open : null;
	const here = { repoRowId: target.repoRowId, branch: target.branch, path: target.path };
	if (prior) {
		const moved = movedTargetParts(prior.target, here);
		if (moved.length > 0) return refused("target_moved", moved);
	}
	const branch = prior?.outcome.branch ?? changeBranch(projectId, baseSha, kind);
	if (prior && prior.baseSha !== baseSha) {
		// A rebase: the branch was cut from an older design. Move it onto the design branch's head —
		// only once that head holds exactly the file this render started from — then commit on top.
		const head = await host.readFile({ repo: target.repo, path: target.path, ref: target.branch });
		if (!head.ok) return refused("github_unavailable");
		if ((head.value?.blobSha ?? null) !== syncedBlob) return refused("base_moved");
		const reset = await host.resetBranch({ repo: target.repo, branch, toBranch: target.branch });
		if (!reset.ok) {
			log.warn("[change-pr] moving the change branch onto the design branch failed", { reason: reset.reason, projectId });
			return refused("github_unavailable");
		}
	}
	// The CLI or MCP client that asked marks the commit and the body (#8482). Only a change carries one.
	const requestedVia = kind === "change" && deps.readRequestedVia ? await deps.readRequestedVia(jobId) : null;
	const opened = await host.openChangeRequest({
		repo: target.repo,
		baseBranch: target.branch,
		headBranch: branch,
		title: kind === "rescan" ? `Re-scan ${target.projectName}: update ${target.path}` : `Change ${target.projectName}: update ${target.path}`,
		body: kind === "rescan" ? rescanBody(target, baseSha) : withBodyMarker(changeBody(target, baseSha), requestedVia),
		commitMessage:
			kind === "rescan" ? `chore(alethia): re-scan ${target.path}` : withTrailer(`chore(alethia): update ${target.path}`, requestedVia),
		files: [{ path: target.path, content: rendered.data.file, expectedBlobSha: syncedBlob }],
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
		origin: changeOrigin(kind, requestedVia, job.user_id ?? null),
	});
	return {
		status: "opened",
		number: opened.value.number,
		url: opened.value.url,
		branch,
		head_sha: opened.value.headSha,
		created: opened.value.created,
		conflict: "none",
		target: { repo_row_id: target.repoRowId, branch: target.branch, path: target.path },
	};
}

// ── reading where it stands ─────────────────────────────────────────────────────────────────

/**
 * Where a project's latest change pull request stands, for the board (GIT-G7b). An opened one carries
 * `openedBy` (#8482): how it was opened and for whom, or null when the loop has no row for it yet.
 * Display only — never an authorization input.
 */
export type ChangePullRequestState =
	| { phase: "none" }
	| { phase: "rendering"; jobId: string }
	| ({ phase: "done"; jobId: string; openedBy?: PullRequestAttribution | null } & ChangeOutcome);

/** The attribution of pull request `number` of repository row `repoRowId`, read as `actor`, or null. */
async function readAttribution(actor: Actor, repoRowId: string, number: number): Promise<PullRequestAttribution | null> {
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select({
				openedVia: gitPullRequests.opened_via,
				openedForUserId: gitPullRequests.opened_for_user_id,
				agentHint: gitPullRequests.agent_hint,
			})
			.from(gitPullRequests)
			.where(and(eq(gitPullRequests.repo_id, repoRowId), eq(gitPullRequests.number, number)))
			.limit(1),
	);
	return row ? describeAttribution(row) : null;
}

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
	if (outcome?.status === "opened" && outcome.target) {
		const openedBy = await readAttribution(actor, outcome.target.repo_row_id, outcome.number);
		return { phase: "done", jobId: row.id, ...outcome, openedBy };
	}
	if (outcome) return { phase: "done", jobId: row.id, ...outcome };
	if (row.status === "FAILED" || row.status === "CANCELLED") {
		return { phase: "done", jobId: row.id, ...refused("render_failed") };
	}
	return { phase: "rendering", jobId: row.id };
}
