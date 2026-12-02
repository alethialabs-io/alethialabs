// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT A CHANGE PULL REQUEST CAME TO, as recorded on its render job (`execution_metadata.change_pull_request`)
// — spec git-app-pr-loop.md §4.3, GIT-G9 and GIT-G9b.
//
// Kept apart from change-pr.ts so that the conflict handling (lib/git/change-conflict/**), which both
// reads these outcomes and is called by change-pr.ts, imports no cycle.

import { z } from "zod";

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
	/**
	 * (G9b) The open change pull request changes a component the synced file also changed, and the
	 * staged rows of that component have not been touched since. `kinds` names the components.
	 */
	"component_conflict",
	/** (G9b) The design repository, branch or path changed while a change pull request is open on the old one. */
	"target_moved",
	/** The render job failed, or posted no file. */
	"render_failed",
	/** GitHub could not be reached, refused the token, or refused the commit for another reason. */
	"github_unavailable",
] as const;

/** One of {@link CHANGE_PULL_REQUEST_REFUSALS}. */
export type ChangePullRequestRefusal = (typeof CHANGE_PULL_REQUEST_REFUSALS)[number];

/**
 * Where a change pull request stands against the design file it changes:
 *
 *   - `none`               — the change was rendered from the file the design branch holds.
 *   - `base_moved`         — the design branch's file is not the one the change was rendered from;
 *                            nothing was written. A sync of that file reconciles it (G9b).
 *   - `component_conflict` — the change and the synced file change the same component; the staged
 *                            rows are kept and nothing is overwritten (`conflicts` names them).
 *   - `target_moved`       — the project's design repository, branch or path changed; the open pull
 *                            request is not followed onto the new target (`moved` says which).
 */
export const CHANGE_CONFLICT_STATUSES = ["none", "base_moved", "component_conflict", "target_moved"] as const;

/** One of {@link CHANGE_CONFLICT_STATUSES}. */
export type ChangeConflictStatus = (typeof CHANGE_CONFLICT_STATUSES)[number];

/** The parts of a design target that can move. */
export const TARGET_PARTS = ["repository", "branch", "path"] as const;

/** One of {@link TARGET_PARTS}. */
export type TargetPart = (typeof TARGET_PARTS)[number];

/** Where an opened change pull request writes: the repository row, the design branch and the file. */
const targetSchema = z.object({
	repo_row_id: z.string(),
	branch: z.string(),
	path: z.string(),
});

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
		/** Where it writes. Absent on outcomes recorded before GIT-G9b. */
		target: targetSchema.optional(),
		/** `component_conflict`: the components, as `<environment>/<kind>[/<name>]`. */
		conflicts: z.array(z.string()).optional(),
		/** `component_conflict`: the staged-row identities of those components (identity.ts `stagedRowKey`). */
		conflict_keys: z.array(z.string()).optional(),
		/** `component_conflict`: the digest of those staged rows when the conflict was found. */
		conflict_rows: z.string().optional(),
		/** `target_moved`: which parts of the target moved. */
		moved: z.array(z.enum(TARGET_PARTS)).optional(),
	}),
	z.object({
		status: z.literal("refused"),
		reason: z.enum(CHANGE_PULL_REQUEST_REFUSALS),
		conflict: z.enum(CHANGE_CONFLICT_STATUSES),
		/** `component_conflict` / `target_moved`: what conflicts or moved. */
		names: z.array(z.string()).optional(),
	}),
]);

/** What one render's end came to: the pull request opened or updated, or why not. */
export type ChangeOutcome = z.infer<typeof changeOutcomeSchema>;

/** An outcome that opened (or updated) a pull request. */
export type OpenedChangeOutcome = Extract<ChangeOutcome, { status: "opened" }>;

/** The `execution_metadata` key the outcome is recorded under. */
export const OUTCOME_KEY = "change_pull_request";

/** The outcome recorded in a render job's `execution_metadata`, or null when none (yet) is. */
export function readChangeOutcome(executionMetadata: unknown): ChangeOutcome | null {
	if (typeof executionMetadata !== "object" || executionMetadata === null) return null;
	if (!(OUTCOME_KEY in executionMetadata)) return null;
	const parsed = changeOutcomeSchema.safeParse(executionMetadata[OUTCOME_KEY]);
	return parsed.success ? parsed.data : null;
}

/** The conflict status a refusal reason implies. */
function conflictOf(reason: ChangePullRequestRefusal): ChangeConflictStatus {
	if (reason === "base_moved" || reason === "component_conflict" || reason === "target_moved") return reason;
	return "none";
}

/** A refused outcome, with the conflict status the reason implies and, when given, what it names. */
export function refused(reason: ChangePullRequestRefusal, names?: readonly string[]): ChangeOutcome {
	if (!names || names.length === 0) return { status: "refused", reason, conflict: conflictOf(reason) };
	return { status: "refused", reason, conflict: conflictOf(reason), names: [...names] };
}
