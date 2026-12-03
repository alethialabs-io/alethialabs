// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SWITCHING WHO WRITES A PROJECT'S DESIGN (spec git-app-pr-loop.md §4.3, G7; #8485; founder rulings
// on #6937, 2026-12-02). The server half; the Settings › General surface is #6937's.
//
//   ui → git   startSwitchToGit: refused unless the project is UI-managed with no switch already
//              waiting, no staged change and no running job. It records the target (repository,
//              branch, path) and opens the proposal pull request adding the exported file
//              (lib/git/pr-loop/proposal.ts). The project STAYS `ui`: it flips only when that pull
//              request merges and its first sync plans no change (lib/git/sync/switch.ts).
//   cancel     cancelSwitchToGit: while a switch waits — for its pull request, its merge or its first
//              sync, or after that sync refused — closes the switch's pull request if one is open and
//              clears the target. A first sync that ends after the cancel finds no target and flips
//              nothing (switch-complete.ts).
//   git → ui   switchToUi: an owner action, confirmed. The PDP decides who that is, by its own verb
//              `project:leave_git_mode` (lib/authz/registry.ts, #8500), which the built-in owner role
//              alone holds by default and a custom role may carry. The file stops being read and is
//              left in the repository; staged rows are kept.
//
// None of these writes a component table: they move the project row only, so the write-path census
// has nothing to gate here. Each is called AFTER the caller authorized `edit` on the project.

import "server-only";

import { and, count, eq, inArray } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, jobs, projectChanges, projects } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import { type DesignTarget, proposalBranch, startProposal } from "@/lib/git/pr-loop/proposal";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import {
	type DesignSource,
	latestMergedPullRequest,
	latestProposalRender,
	latestSwitchPullRequest,
	readDesignSource,
	syncAttempts,
} from "@/lib/git/sync/last-merge";
import { closeSwitchPullRequest, type SwitchCloseOutcome } from "@/lib/git/sync/switch-close";
import { switchRefusalOf } from "@/lib/git/sync/switch-refusal";
import type { SwitchRefusal } from "@/lib/git/sync/summary";
import { readDesignFilePlanResult } from "@/lib/git/pr-loop/candidate";
import { settleLoopOnLeavingGit } from "@/lib/git/pr-loop/leave-git";

/** The machine-readable codes a switch refusal carries (`ActionRefusal.code`); a client branches on these. */
export const SWITCH_REFUSAL_CODES = {
	notFound: "project_not_found",
	alreadyGit: "already_git_managed",
	alreadyUi: "already_ui_managed",
	switchPending: "switch_pending",
	notSwitching: "not_switching",
	stagedChanges: "staged_changes",
	runningJob: "running_job",
	repositoryNotAvailable: "repository_not_available",
	confirmationRequired: "confirmation_required",
} as const;

/**
 * Where a ui → git switch stands.
 *
 *   - `opening_pull_request`    — the file is being rendered; the App opens the pull request next.
 *   - `pull_request_not_opened` — the render ended without a pull request (cancel and start again).
 *   - `awaiting_merge`          — the pull request is open.
 *   - `pull_request_closed`     — it was closed without merging (cancel, or start again).
 *   - `syncing`                 — it merged; the first sync is planning the merged file.
 *   - `sync_not_started`        — it merged, but no first sync could be queued (retry it).
 *   - `refused`                 — the first sync did not flip the project; `reason` says why.
 */
export type SwitchStatus =
	| "opening_pull_request"
	| "pull_request_not_opened"
	| "awaiting_merge"
	| "pull_request_closed"
	| "syncing"
	| "sync_not_started"
	| "refused";

/** Where a git-managed project's last merge stands: synced, being synced, or failed (retry it). */
export type LastSyncStatus = "synced" | "syncing" | "failed";

/** A project's management mode as a client reads it (the CLI's wire shape, snake_case). */
export interface ManagementState {
	project_id: string;
	mode: "ui" | "git";
	/** The design repository a git project reads or a switch targets, `owner/name`; null when none. */
	repository: string | null;
	branch: string | null;
	path: string | null;
	last_synced_sha: string | null;
	/** A ui → git switch waiting on its pull request or its first sync; null when none. */
	switch: {
		status: SwitchStatus;
		pull_request_number: number | null;
		/** Why the first sync did not flip the project, for `refused`; null otherwise. */
		reason: SwitchRefusal | null;
	} | null;
	/** A git-managed project's last merge; null for a UI-managed one or before the first merge. */
	last_sync: { status: LastSyncStatus; merge_sha: string; pull_request_number: number } | null;
}

/** A job that has not ended. */
const RUNNING_STATUSES = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/** True when `status` is one of {@link RUNNING_STATUSES}. */
function isRunning(status: string): boolean {
	return RUNNING_STATUSES.some((s) => s === status);
}

/** The switch a UI-managed project with a recorded target is waiting on, and its pull request row id. */
async function switchOf(source: DesignSource): Promise<{ view: NonNullable<ManagementState["switch"]>; pullRequestId: string | null }> {
	const render = await latestProposalRender(source.projectId);
	const pr =
		render && source.repoRowId && source.branch
			? await latestSwitchPullRequest(source.repoRowId, source.branch, render.createdAt)
			: null;
	if (!pr) {
		const status: SwitchStatus = render && isRunning(render.status) ? "opening_pull_request" : "pull_request_not_opened";
		return { view: { status, pull_request_number: null, reason: null }, pullRequestId: null };
	}
	const view = (status: SwitchStatus, reason: SwitchRefusal | null = null) => ({
		view: { status, pull_request_number: pr.number, reason },
		pullRequestId: pr.id,
	});
	if (pr.state === "open") return view("awaiting_merge");
	if (pr.state === "closed" || pr.mergeSha === null) return view("pull_request_closed");
	const attempts = await syncAttempts(source.projectId, pr.id, pr.mergeSha);
	if (!attempts.latest) return view("sync_not_started");
	if (isRunning(attempts.latest.status)) return view("syncing");
	const refusal = switchRefusalOf(attempts.latest.status === "SUCCESS" ? readDesignFilePlanResult(attempts.latest.metadata) : null);
	// A first sync that planned no change and still left the project `ui` was refused by its actor.
	return view("refused", refusal ?? "no_actor");
}

/** Where a git-managed project's last merge stands, or null before its first merge. */
async function lastSyncOf(source: DesignSource): Promise<ManagementState["last_sync"]> {
	if (!source.repoRowId || !source.branch) return null;
	const merge = await latestMergedPullRequest(source.repoRowId, source.branch);
	if (!merge || merge.mergeSha === null) return null;
	const base = { merge_sha: merge.mergeSha, pull_request_number: merge.number };
	if (source.lastSyncedSha === merge.mergeSha) return { status: "synced", ...base };
	const attempts = await syncAttempts(source.projectId, merge.id, merge.mergeSha);
	return { status: attempts.latest && isRunning(attempts.latest.status) ? "syncing" : "failed", ...base };
}

/**
 * Project `projectId`'s management mode in `actor`'s org, as a client shows it. The caller has
 * authorized `view` on the project. Throws a `not-found` refusal when there is no such project.
 */
export async function readManagementState(actor: Actor, projectId: string): Promise<ManagementState> {
	const source = await readDesignSource(projectId, actor.orgId);
	if (!source) throw new ActionRefusal("not-found", "Project not found.", undefined, SWITCH_REFUSAL_CODES.notFound);
	const base = {
		project_id: projectId,
		mode: source.mode,
		repository: source.repository,
		branch: source.branch,
		path: source.path,
		last_synced_sha: source.lastSyncedSha,
	};
	if (source.mode === "git") return { ...base, switch: null, last_sync: await lastSyncOf(source) };
	if (!source.repoRowId) return { ...base, switch: null, last_sync: null };
	return { ...base, switch: (await switchOf(source)).view, last_sync: null };
}

/** The repository row of `fullName` (`owner/name`) on an active installation of `orgId`, or null. */
export async function resolveDesignRepository(orgId: string, fullName: string): Promise<string | null> {
	const rows = await getServiceDb()
		.select({ id: gitInstallationRepos.id, fullName: gitInstallationRepos.full_name, removedAt: gitInstallationRepos.removed_at })
		.from(gitInstallationRepos)
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.where(and(eq(gitInstallations.org_id, orgId), eq(gitInstallations.status, "active")));
	// GitHub repository names are case-insensitive.
	const wanted = fullName.toLowerCase();
	const live = rows.filter((r) => r.removedAt === null && r.fullName.toLowerCase() === wanted);
	return live.length === 1 ? live[0].id : null;
}

/**
 * Starts a ui → git switch of project `projectId` to `target`, as `actor` (authorized for `edit`).
 * Refused, by code, when the project is already git-managed, a switch is already waiting, it has
 * staged changes or a running job, or the repository is not a live repository of an active
 * installation of the org. Answers the state after the start.
 */
export async function startSwitchToGit(actor: Actor, projectId: string, target: DesignTarget): Promise<ManagementState> {
	const source = await readDesignSource(projectId, actor.orgId);
	if (!source) throw new ActionRefusal("not-found", "Project not found.", undefined, SWITCH_REFUSAL_CODES.notFound);
	if (source.mode === "git") {
		throw new ActionRefusal("conflict", "This project is already managed in git.", undefined, SWITCH_REFUSAL_CODES.alreadyGit);
	}
	if (source.repoRowId) {
		throw new ActionRefusal(
			"conflict",
			"A switch to git is already waiting for this project. Cancel it before starting another.",
			undefined,
			SWITCH_REFUSAL_CODES.switchPending,
		);
	}
	const db = getServiceDb();
	const [staged] = await db.select({ n: count() }).from(projectChanges).where(eq(projectChanges.project_id, projectId));
	if ((staged?.n ?? 0) > 0) {
		throw new ActionRefusal(
			"conflict",
			"This project has staged changes. Apply or discard them first: the file the switch commits is the design as it is applied.",
			undefined,
			SWITCH_REFUSAL_CODES.stagedChanges,
		);
	}
	const [running] = await db
		.select({ n: count() })
		.from(jobs)
		.where(and(eq(jobs.project_id, projectId), inArray(jobs.status, [...RUNNING_STATUSES])));
	if ((running?.n ?? 0) > 0) {
		throw new ActionRefusal(
			"conflict",
			"A job is running on this project. Wait for it to finish before switching to git.",
			undefined,
			SWITCH_REFUSAL_CODES.runningJob,
		);
	}
	const started = await startProposal(actor, projectId, target);
	if (!started.ok) {
		if (started.reason === "repository_not_available") {
			throw new ActionRefusal(
				"conflict",
				"That repository is not available: it must be a repository of an active Alethia app installation of this organization.",
				undefined,
				SWITCH_REFUSAL_CODES.repositoryNotAvailable,
			);
		}
		if (started.reason === "not_ui_managed") {
			throw new ActionRefusal("conflict", "This project is already managed in git.", undefined, SWITCH_REFUSAL_CODES.alreadyGit);
		}
		throw new ActionRefusal("not-found", "Project not found.", undefined, SWITCH_REFUSAL_CODES.notFound);
	}
	return readManagementState(actor, projectId);
}

/** The collaborators of a cancel that reach GitHub, replaceable in tests. */
export interface CancelDeps {
	loadSwitchRepo: (repoRowId: string) => Promise<{ repo: GitRepoRef; registrationId: string | null } | null>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	closePullRequest: (app: GitHubAppCredentials, input: { repo: GitRepoRef; number: number; headRef: string }) => Promise<SwitchCloseOutcome>;
}

/** The repository row `repoRowId` as a GitHub reference, with its installation's registration. */
async function loadSwitchRepo(repoRowId: string): Promise<{ repo: GitRepoRef; registrationId: string | null } | null> {
	const [row] = await getServiceDb()
		.select({
			fullName: gitInstallationRepos.full_name,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			installationId: gitInstallations.installation_id,
			registrationId: gitInstallations.registration_id,
		})
		.from(gitInstallationRepos)
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.where(eq(gitInstallationRepos.id, repoRowId))
		.limit(1);
	if (!row) return null;
	const [owner, name] = row.fullName.split("/");
	return {
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
	};
}

/** The production collaborators. */
export const defaultCancelDeps: CancelDeps = {
	loadSwitchRepo,
	loadApp: loadAppCredentialsFor,
	closePullRequest: (app, input) => closeSwitchPullRequest(app, input),
};

/** What a cancel did: the state after it, and what became of the switch's pull request. */
export interface CancelResult {
	state: ManagementState;
	/** `closed`, `none` (no open pull request), or `left_open` (GitHub could not be asked; close it by hand). */
	pull_request: "closed" | "none" | "left_open";
	pull_request_number: number | null;
}

/**
 * Cancels the ui → git switch of project `projectId`, as `actor` (authorized for `edit`): closes the
 * switch's pull request when it is open, and clears the target. The target is cleared even when
 * GitHub cannot be asked — a pull request merged after the cancel finds no switch and flips nothing —
 * and the result says the pull request was left open. Refused, by code, when no switch is waiting.
 */
export async function cancelSwitchToGit(actor: Actor, projectId: string, deps: CancelDeps = defaultCancelDeps): Promise<CancelResult> {
	const source = await readDesignSource(projectId, actor.orgId);
	if (!source) throw new ActionRefusal("not-found", "Project not found.", undefined, SWITCH_REFUSAL_CODES.notFound);
	if (source.mode === "git" || !source.repoRowId) {
		throw new ActionRefusal("conflict", "No switch to git is waiting for this project.", undefined, SWITCH_REFUSAL_CODES.notSwitching);
	}
	const { view } = await switchOf(source);
	let pullRequest: CancelResult["pull_request"] = "none";
	if (view.status === "awaiting_merge" && view.pull_request_number !== null) {
		const repo = await deps.loadSwitchRepo(source.repoRowId);
		const app = repo ? await deps.loadApp(repo.registrationId) : null;
		const outcome =
			repo && app
				? await deps.closePullRequest(app, { repo: repo.repo, number: view.pull_request_number, headRef: proposalBranch(projectId) })
				: "failed";
		pullRequest = outcome === "closed" ? "closed" : outcome === "not_open" ? "none" : "left_open";
	}
	await withActorScope(actor, (tx) =>
		tx
			.update(projects)
			.set({ design_repo_id: null, design_branch: null, design_path: null, updated_at: new Date() })
			.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId), eq(projects.management_mode, "ui"))),
	);
	return {
		state: await readManagementState(actor, projectId),
		pull_request: pullRequest,
		pull_request_number: pullRequest === "none" ? null : view.pull_request_number,
	};
}

/**
 * Whether `actor` may take project `projectId` out of git mode: the PDP's `project:leave_git_mode`
 * on that project (#8500). The built-in owner role holds it and admin does not; a custom role that
 * carries it, org-wide or granted on this project, may switch too. It is its own verb, not
 * `org:manage_agents` (#8493's stand-in), so granting agent policy no longer implies leaving git.
 */
async function mayLeaveGit(actor: Actor, projectId: string): Promise<boolean> {
	const decision = await getPdp().can(actor, "leave_git_mode", { type: "project", id: projectId });
	return decision.allowed;
}

/**
 * Switches git-managed project `projectId` back to `ui`, as `actor` (authorized for `edit`): only with
 * `confirmed` true, and only for someone holding `project:leave_git_mode` (the PDP, {@link mayLeaveGit}). The file stops being read
 * and stays in the repository; staged rows are kept; the target and the synced commit are cleared.
 */
export async function switchToUi(actor: Actor, projectId: string, confirmed: boolean): Promise<ManagementState> {
	const source = await readDesignSource(projectId, actor.orgId);
	if (!source) throw new ActionRefusal("not-found", "Project not found.", undefined, SWITCH_REFUSAL_CODES.notFound);
	if (source.mode === "ui") {
		throw new ActionRefusal(
			"conflict",
			source.repoRowId ? "This project is not managed in git yet. Cancel its switch instead." : "This project is already managed in the console.",
			undefined,
			source.repoRowId ? SWITCH_REFUSAL_CODES.switchPending : SWITCH_REFUSAL_CODES.alreadyUi,
		);
	}
	if (!(await mayLeaveGit(actor, projectId))) {
		throw new ForbiddenError(
			"leave_git_mode",
			{ type: "project", id: projectId },
			"switching a project back from git needs the Leave git mode permission",
		);
	}
	if (!confirmed) {
		throw new ActionRefusal(
			"conflict",
			"Switching back to the console stops reading the design file and lets edits write the project directly again. Confirm it to continue.",
			undefined,
			SWITCH_REFUSAL_CODES.confirmationRequired,
		);
	}
	await withActorScope(actor, (tx) =>
		tx
			.update(projects)
			.set({ management_mode: "ui", design_repo_id: null, design_branch: null, design_path: null, last_synced_sha: null, updated_at: new Date() })
			.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId), eq(projects.management_mode, "git"))),
	);
	// The open pull requests' "Alethia plan" checks end `neutral`, saying why (lib/git/pr-loop/leave-git.ts, #8501).
	if (source.repoRowId && source.branch) {
		await settleLoopOnLeavingGit(actor, { projectId, repoRowId: source.repoRowId, branch: source.branch });
	}
	return readManagementState(actor, projectId);
}
