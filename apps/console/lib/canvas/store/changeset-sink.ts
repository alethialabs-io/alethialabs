"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a changeset GOES (#6764, #6937).
//
// What the board does with a changeset depends on how the project is managed:
//
//   - `apply`        — the design is saved to the environment and planned; committing deploys
//                      exactly the plan that was reviewed. The review view drives this one.
//   - `pull-request` — the project is managed in git, so the design lives in `alethia.yaml`. The
//                      board stages its draft and opens (or updates) the change pull request; the
//                      plan runs on the pull request as its "Alethia plan" check, never in the
//                      console first (founder ruling on #6937, 2026-12-02).
//
// No file in this directory reads a project's management mode. The board's changes bar does
// (components/design-project/canvas/pending-changes-bar.tsx): a git-managed project gets the git bar,
// which holds the `pull-request` sink, and every other project the review view, which holds `apply`.

import { useMemo } from "react";
import { planEnvironmentAction, saveDesignAction, stageDesignAction } from "@/app/server/actions/canvas-writes";
import { applyPlan } from "@/app/server/actions/jobs";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import { configName } from "@/components/design-project/canvas/graph/node-config";
import type { CanvasNode } from "@/components/design-project/canvas/graph/types";
import type { ActionResult } from "@/lib/actions/result";
import type { ChangeStart } from "@/lib/git/change-pr/change-pr";
import type { designSaveSchema, ProjectFormData } from "@/lib/validations/project-form.schema";
import type { z } from "zod";
import { diffFields, diffNodes } from "./derive";
import type { FieldChange, PendingChange, StagedOperation } from "./types";

/** The two ways a changeset can leave the board. */
export type ChangesetSinkKind = "apply" | "pull-request";

/**
 * One component change, in the shape `packages/core/designfile`'s `Edit` takes: the environment's
 * name, the component kind as the design file spells it (`databases`, `cluster`), the component's
 * name (empty for a kind with one component per environment), what to do, and the fields to write.
 *
 * `fields` follows `Edit.Fields`: a field not named keeps what the file says, and a field named
 * with a null value is written as null. An `update` therefore names only the fields that changed.
 */
export interface ChangesetEdit {
	environment: string;
	kind: string;
	name: string;
	action: "create" | "update" | "remove";
	fields: Record<string, unknown>;
}

/** A changeset handed to a sink: the design to reach, and what differs from the saved design. */
export interface ChangesetInput {
	projectId: string;
	/** The environment's id; null means the project's default environment. */
	environmentId: string | null;
	/** The environment's name, as the design file names it. */
	environmentName: string;
	/** The whole drafted design, validated. The apply sink saves this. */
	design: ProjectFormData;
	/** What is pending, one row per node. */
	changes: PendingChange[];
	/** What is pending, one row per field. */
	fieldChanges: FieldChange[];
	/** The same changes as design-file edits. The pull-request sink writes these. */
	edits: ChangesetEdit[];
	/** Out-of-band operations staged with the design changes. */
	operations: StagedOperation[];
}

/** What a commit acts on: the plan that was reviewed. */
export interface CommitInput {
	projectId: string;
	environmentId: string | null;
	/** The plan `plan()` answered with, once it succeeded and was reviewed. */
	planJobId: string;
}

/** What a commit produced: a deploy job (apply), or a pull request's address (pull-request). */
export interface CommitOutcome {
	jobId?: string;
	url?: string;
}

/**
 * The `apply` sink: plan the changeset, then commit the reviewed plan. The review view calls only this.
 */
export interface ApplyChangesetSink {
	readonly kind: "apply";
	/** The verb on the commit button: "Deploy". */
	readonly primaryLabel: string;
	/** Compute a plan of the changeset. Answers the plan job to review. */
	plan(input: ChangesetInput): Promise<ActionResult<{ planJobId: string }>>;
	/** Commit the reviewed plan. */
	commit(input: CommitInput): Promise<ActionResult<CommitOutcome>>;
}

/** What the pull-request sink is handed: the board's whole draft for the environment it edits. */
export interface PullRequestInput {
	projectId: string;
	/** The environment's id; null means the project's default environment. */
	environmentId: string | null;
	/**
	 * The whole drafted design, validated as a SAVE is (a project with no cloud account yet can stage
	 * too). Staged as the diff against what the environment holds.
	 */
	design: z.infer<typeof designSaveSchema>;
}

/**
 * The `pull-request` sink: stages the draft and opens, or brings up to date, the project's change
 * pull request. A start the server refused for a reason the board words itself (`not_synced`,
 * `unsupported_component`, a conflict, …) is a SUCCESSFUL answer carrying `{ ok: false, reason }`:
 * the refusal is the pull request's state, not an error of the call.
 */
export interface PullRequestChangesetSink {
	readonly kind: "pull-request";
	/** The verb on the bar's primary button: "Open pull request". */
	readonly primaryLabel: string;
	/** Stage the draft, then start the change pull request from everything staged. */
	open(input: PullRequestInput): Promise<ActionResult<ChangeStart>>;
}

/** A sink of either kind. A caller that needs one narrows by `kind`. */
export type ChangesetSink = ApplyChangesetSink | PullRequestChangesetSink;

/**
 * The pending changes as design-file edits.
 *
 * A new node is a `create` carrying its whole config; a removed node is a `remove`; a modified
 * node is an `update` carrying only the fields whose value changed (a field the draft dropped is
 * written as null). A re-placement onto another cloud identity is not a field of the design file's
 * component and is not carried: the file's `cloud.account` is project-wide.
 */
export function changesetEdits(
	environmentName: string,
	baseline: CanvasNode[],
	designNodes: CanvasNode[],
): ChangesetEdit[] {
	const byId = new Map(designNodes.map((n) => [n.id, n]));
	const saved = new Map(baseline.map((n) => [n.id, n]));
	const fieldRows = diffFields(baseline, designNodes);
	const edits: ChangesetEdit[] = [];
	for (const change of diffNodes(baseline, designNodes)) {
		const node = change.op === "removed" ? saved.get(change.id) : byId.get(change.id);
		if (!node) continue;
		const def = NODE_REGISTRY[node.data.kind];
		const head = {
			environment: environmentName,
			kind: def.schemaKey,
			name: def.cardinality === "array" ? (configName(node.data) ?? "") : "",
		};
		if (change.op === "removed") {
			edits.push({ ...head, action: "remove", fields: {} });
			continue;
		}
		if (change.op === "new") {
			edits.push({ ...head, action: "create", fields: { ...node.data.config } });
			continue;
		}
		const fields: Record<string, unknown> = {};
		for (const row of fieldRows) {
			if (row.id !== change.id || row.field === null || row.field === "cloud_identity_id") {
				continue;
			}
			fields[row.field] = row.after === undefined ? null : row.after;
		}
		if (Object.keys(fields).length > 0) edits.push({ ...head, action: "update", fields });
	}
	return edits;
}

/**
 * The `apply` sink: `plan` saves the drafted design to the environment and queues a plan of it;
 * `commit` deploys exactly the plan that was reviewed. Both run the server actions the board
 * already uses, so every authorization, gate and refusal is the one that already exists.
 */
export function createApplySink(): ApplyChangesetSink {
	return {
		kind: "apply",
		primaryLabel: "Deploy",
		plan: async (input) => {
			const saved = await saveDesignAction({
				projectId: input.projectId,
				environmentId: input.environmentId,
				design: input.design,
			});
			if (!saved.ok) return saved;
			const planned = await planEnvironmentAction({
				projectId: input.projectId,
				environmentId: saved.data.environmentId,
			});
			if (!planned.ok) return planned;
			return { ok: true, data: { planJobId: planned.data.jobId } };
		},
		commit: async (input) => {
			const applied = await applyPlan({ planJobId: input.planJobId, runnerId: null });
			if (!applied.ok) return applied;
			return { ok: true, data: { jobId: applied.data.jobId } };
		},
	};
}

/**
 * The `pull-request` sink. `open` stages the draft first (`stageDesignAction`): the file is rendered
 * from the STAGED rows, and the board's draft lives in the tab until then. A refused stage is answered
 * as it is and nothing is opened. Then `openChangePullRequest` (app/server/actions/git/change-pr.ts),
 * which authorizes `edit` and answers its own refusals as data; a THROW from it (an authorization
 * failure, no server answer) propagates, and the caller's `useActionMutation` turns it into a failure.
 *
 * That action is loaded when `open` runs, not with this module: its module graph is the git loop's,
 * and every board that imports this sink (and every board test) would otherwise carry it.
 */
export function createPullRequestSink(): PullRequestChangesetSink {
	return {
		kind: "pull-request",
		primaryLabel: "Open pull request",
		open: async (input) => {
			const staged = await stageDesignAction({
				projectId: input.projectId,
				environmentId: input.environmentId,
				design: input.design,
			});
			if (!staged.ok) return staged;
			const { openChangePullRequest } = await import("@/app/server/actions/git/change-pr");
			return { ok: true, data: await openChangePullRequest(input.projectId) };
		},
	};
}

/** The `apply` sink, for the review view: it plans and deploys, which only a UI-managed project does. */
export function useApplySink(): ApplyChangesetSink {
	return useMemo(() => createApplySink(), []);
}

/** The `pull-request` sink, for a board that already knows its project is git-managed. */
export function usePullRequestSink(): PullRequestChangesetSink {
	return useMemo(() => createPullRequestSink(), []);
}
