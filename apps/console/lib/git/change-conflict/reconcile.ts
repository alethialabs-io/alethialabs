// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RECONCILING an open change pull request after `alethia.yaml` moved (spec git-app-pr-loop.md §4.3,
// GIT-G9b).
//
// A change pull request is rendered from the design synced at one commit (GIT-G9). When the design
// branch moves — another pull request merged — and the project syncs the new file (GIT-G6), the open
// change is stale. This decides, once per sync, what becomes of it:
//
//   target moved   → the project's design repository, branch or path is no longer the one the pull
//                    request writes to. It is marked `target_moved`, naming what moved, and NOT
//                    followed: nothing is opened on the new target while it stays open.
//   conflict       → a staged component is one the move also changed (by component identity,
//                    identity.ts). It is marked `component_conflict`, naming the components; the
//                    staged rows are kept and nothing is written. A start stays refused until the
//                    person re-stages or discards those rows (change-pr.ts `openChangeBlock`).
//   still applies  → the staged rows are rendered again over the new synced design, as the person
//                    who asked for the change; the render's end moves the SAME branch onto the design
//                    branch's head and commits there, so the same pull request is updated.
//
// It runs after every DESIGN_FILE job end (the job-status route), which is where the sync commits
// `last_synced_sha`. That makes it frequent, so it is cheap when there is nothing to do (two reads)
// and idempotent: a marked pull request is not marked again, a re-render in flight is waited for, one
// already on the synced commit is current, and a re-render that ended without opening is not retried
// on the same synced commit (or every render's end would queue the next).

import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { projectChanges, projectEnvironments } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import {
	type ChangeStart,
	type ChangeTarget,
	changeHostFor,
	movedTargetParts,
	readChangeTarget,
	recordOutcome,
	startChangePullRequest,
} from "@/lib/git/change-pr/change-pr";
import { type ChangeHistory, readOpenChange } from "@/lib/git/change-pr/open-change";
import type { ChangeOutcome, ChangePullRequestRefusal } from "@/lib/git/change-pr/outcome";
import type { StagedRow } from "@/lib/git/change-pr/overlay";
import { loopActor } from "@/lib/git/pr-loop/loop-actor";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { ProposalHost } from "@/lib/git/pr-loop/github-host";
import { log } from "@/lib/observability/log";
import { componentConflicts, conflictRowsDigest, type EnvironmentName } from "./identity";

/** What a reconcile came to. */
export type ReconcileResult =
	/** No open change pull request, or the project is not (or no longer) git-managed and synced. */
	| { kind: "none" }
	/** A render of the project's change is still running; the reconcile after it decides. */
	| { kind: "in_flight" }
	/** The open change pull request was rendered from the synced commit, or is already marked. */
	| { kind: "current" }
	/** It was marked; nothing was written to GitHub. */
	| { kind: "marked"; conflict: "component_conflict" | "target_moved"; names: string[] }
	/** The staged rows are being rendered again onto the synced design; `jobId` is that render. */
	| { kind: "rebasing"; jobId: string }
	/** It could not be decided now; the next reconcile tries again. */
	| { kind: "deferred"; reason: "github_unavailable" | "no_actor" | "already_attempted" | ChangePullRequestRefusal };

/** The collaborators of {@link reconcileChangePullRequest}, replaceable in tests. */
export interface ReconcileDeps {
	readChangeTarget: (projectId: string) => Promise<ChangeTarget | ChangePullRequestRefusal>;
	readOpenChange: (projectId: string) => Promise<ChangeHistory>;
	recordOutcome: (jobId: string, outcome: ChangeOutcome) => Promise<void>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<ProposalHost | null>;
	/** The person who asked for the change, as they resolve into the org TODAY, when they may still `edit` it. */
	actorFor: (userId: string, orgId: string, projectId: string) => Promise<Actor | null>;
	readStagedRows: (projectId: string) => Promise<StagedRow[]>;
	readEnvironments: (projectId: string) => Promise<EnvironmentName[]>;
	start: (actor: Actor, projectId: string) => Promise<ChangeStart>;
}

/** The person `userId` as an actor in `orgId`, when they may still `edit` project `projectId`. */
async function editorActor(userId: string, orgId: string, projectId: string): Promise<Actor | null> {
	const actor = await loopActor(userId, orgId);
	if (!actor) return null;
	const decision = await getPdp().can(actor, "edit", { type: "project", id: projectId });
	return decision.allowed ? actor : null;
}

/** Every staged row of `projectId`. Service role: the project id is the scope. */
async function readStagedRowsAsService(projectId: string): Promise<StagedRow[]> {
	return getServiceDb()
		.select({
			environment_id: projectChanges.environment_id,
			component_type: projectChanges.component_type,
			op: projectChanges.op,
			payload: projectChanges.payload,
		})
		.from(projectChanges)
		.where(eq(projectChanges.project_id, projectId));
}

/** Every environment of `projectId`: its id, name and whether it is the default. */
async function readEnvironments(projectId: string): Promise<EnvironmentName[]> {
	return getServiceDb()
		.select({ id: projectEnvironments.id, name: projectEnvironments.name, is_default: projectEnvironments.is_default })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.project_id, projectId));
}

const defaultDeps: ReconcileDeps = {
	readChangeTarget,
	readOpenChange: (projectId) => readOpenChange(projectId, null),
	recordOutcome,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => changeHostFor(app, repo),
	actorFor: editorActor,
	readStagedRows: readStagedRowsAsService,
	readEnvironments,
	start: (actor, projectId) => startChangePullRequest(actor, projectId),
};

/**
 * Reconciles the open change pull request of `projectId` with the design the project last synced:
 * marks it `target_moved` or `component_conflict`, or renders its staged rows again so that the same
 * pull request is brought onto the new file. See the module comment for the three roads.
 */
export async function reconcileChangePullRequest(projectId: string, deps: ReconcileDeps = defaultDeps): Promise<ReconcileResult> {
	const target = await deps.readChangeTarget(projectId);
	if (typeof target === "string" || target.lastSyncedSha === null || target.orgId === null) return { kind: "none" };
	const history = await deps.readOpenChange(projectId);
	if (history.inFlight) return { kind: "in_flight" };
	const open = history.open;
	if (!open) return { kind: "none" };
	const { outcome } = open;

	const moved = movedTargetParts(open.target, { repoRowId: target.repoRowId, branch: target.branch, path: target.path });
	if (moved.length > 0) {
		if (outcome.conflict === "target_moved") return { kind: "current" };
		await deps.recordOutcome(open.jobId, { ...outcome, conflict: "target_moved", moved });
		return { kind: "marked", conflict: "target_moved", names: moved };
	}
	if (open.baseSha === target.lastSyncedSha) return { kind: "current" };
	// Already reported against an earlier move; the person's re-staging is what lifts it.
	if (outcome.conflict === "component_conflict") return { kind: "current" };
	// A render onto this synced commit already ran and did not open (GitHub refused, the branch moved
	// again): retrying here would queue a render after every render's end. The person's next start retries.
	if (history.newestBaseSha === target.lastSyncedSha) return { kind: "deferred", reason: "already_attempted" };

	const rows = await deps.readStagedRows(projectId);
	if (rows.length === 0) return { kind: "deferred", reason: "nothing_staged" };

	const app = await deps.loadApp(target.registrationId);
	const host = app ? await deps.host(app, target.repo) : null;
	if (!host) return { kind: "deferred", reason: "github_unavailable" };
	const before = await host.readFile({ repo: target.repo, path: target.path, ref: open.baseSha });
	const after = await host.readFile({ repo: target.repo, path: target.path, ref: target.lastSyncedSha });
	if (!before.ok || !after.ok) return { kind: "deferred", reason: "github_unavailable" };
	const conflicts = componentConflicts(
		rows,
		await deps.readEnvironments(projectId),
		before.value?.content ?? null,
		after.value?.content ?? null,
	);
	if (conflicts.components.length > 0) {
		await deps.recordOutcome(open.jobId, {
			...outcome,
			conflict: "component_conflict",
			conflicts: conflicts.components,
			conflict_keys: conflicts.rowKeys,
			conflict_rows: conflictRowsDigest(rows, conflicts.rowKeys),
		});
		return { kind: "marked", conflict: "component_conflict", names: conflicts.components };
	}

	const actor = await deps.actorFor(open.userId, target.orgId, projectId);
	if (!actor) {
		log.warn("[change-conflict] the person who asked for the change can no longer edit the project", { projectId });
		return { kind: "deferred", reason: "no_actor" };
	}
	const started = await deps.start(actor, projectId);
	if (!started.ok) return { kind: "deferred", reason: started.reason };
	return { kind: "rebasing", jobId: started.jobId };
}
