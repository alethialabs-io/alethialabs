// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// STAGING A PROPOSAL'S DECISIONS ON THE SERVER (#8730): what the CLI and an agent decide lands in the
// project's staged changes, because neither has a browser draft to apply it to.
//
// The board decides through `decideProposalChanges` and then applies each accepted change to its own
// draft, which it stages when the person saves. A CLI or an agent has no draft, so its decisions go
// through `decideAndStageProposalChanges` (lib/proposals/server.ts): the SAME checks, under the same
// lock, onto the same row — and in the same transaction, each accepted or edited change is written to
// `project_changes`, the table the board's Pending Changes tray and the change pull request
// (lib/git/change-pr) read. Founder ruling 2026-12-04: decisions are staged server-side, never
// applied. Nothing here writes a component table, so in a git-managed project the staged rows become
// a pull request (`alethia changes open-pr`, the MCP tool `open_change_pull_request`), and in any
// other project they wait for a person to apply them — an agent's apply needs an approval (table 4.2,
// lib/approvals/policy.ts).
//
// This file is the pure half: which rows a set of decisions puts and takes back. The writes are in
// repository.ts.

import {
	type ProposalChange,
	type ProposalChangeset,
	type ProposalDecision,
	type ProposalRefusalReason,
	parseProposalChangeKey,
	proposalNameField,
} from "./contract";

/** A decision that puts a change into the staged changes. */
function isStagedDecision(decision: ProposalDecision): boolean {
	return decision === "accepted" || decision === "edited";
}

/** What a set of decisions does to the staged changes. */
export interface StagingPlan {
	/** Changes to stage, each replacing any row already staged for the same component. */
	put: ProposalChange[];
	/** Changes staged before this call and taken back by it (rejected, or back to pending). */
	drop: ProposalChange[];
}

/**
 * The staging that follows from deciding `keys`, given the changes before (`before`) and after
 * (`after`) the decisions. An accepted or edited change is staged with the payload it now holds; a
 * change that was staged and is now rejected or pending is taken back. A change the call did not
 * decide is left as it is.
 */
export function stagingPlan(
	before: readonly ProposalChange[],
	after: readonly ProposalChange[],
	keys: readonly string[],
): StagingPlan {
	const put: ProposalChange[] = [];
	const drop: ProposalChange[] = [];
	for (const key of keys) {
		const now = after.find((c) => c.key === key);
		const was = before.find((c) => c.key === key);
		if (!now) continue;
		if (isStagedDecision(now.decision)) put.push(now);
		else if (was && isStagedDecision(was.decision)) drop.push(now);
	}
	return { put, drop };
}

/** How a staged row is found again: its component type, and the name its payload carries (none for a singleton). */
export interface StagedComponent {
	componentType: string;
	/** The payload field the name is in (`name`, or `repo_url` for a source repository). */
	nameField: string;
	/** Null for a kind with one component per environment (network, cluster, …). */
	name: string | null;
}

/** The component a change is staged for, read from its key. */
export function stagedComponentOf(change: Pick<ProposalChange, "key" | "component_type">): StagedComponent {
	const parsed = parseProposalChangeKey(change.key);
	return {
		componentType: change.component_type,
		nameField: proposalNameField(change.component_type),
		name: parsed?.name ?? null,
	};
}

/** A staged row as the merge below reads it: its component type and the payload that names it. */
export interface StagedRowShape {
	component_type: string;
	payload: Record<string, unknown> | null;
}

/** Whether a staged row is the one staged for `component`. */
export function rowIsComponent(row: StagedRowShape, component: StagedComponent): boolean {
	if (row.component_type !== component.componentType) return false;
	return component.name === null || row.payload?.[component.nameField] === component.name;
}

/**
 * THE BOARD'S STAGING MERGES; IT NEVER REPLACES A DECISION (#8826).
 *
 * The board's own writes — a git-managed board's Stage, a save, a deploy and Discard — used to delete
 * every row staged in the environment and write the board's diff in their place. A change the CLI or
 * an agent accepted while the board was open is staged on the server and is in nobody's draft, so it
 * was deleted by the next save: the proposal still said "accepted", and nothing anywhere held it.
 *
 * So a board write clears only the rows that are not a proposal decision's. A staged row is KEPT when
 * the open proposal holds an accepted or edited change for its component AND the board's own diff has
 * no row for that component. When the board does have one — the person brought the change into the
 * draft, or edited that component by hand — the board's row is the newer word on it, and the decided
 * row is replaced by it, as the board replaces any row.
 *
 * Why merge rather than refuse a save over a newer staging revision: a refusal only defers the loss.
 * The board's draft has no row for a change decided elsewhere, so after a reload the same save would
 * delete it all the same. Merging keeps the decision staged until a decision takes it back (rejected,
 * or back to pending, unstages it in the same call) or the board's draft takes it over.
 *
 * Returns the rows of `staged` a board write may delete; `boardRows` is the board's diff (empty for
 * Discard, which writes none).
 */
export function boardClearableRows<T extends StagedRowShape>(
	staged: readonly T[],
	changes: readonly ProposalChange[],
	boardRows: readonly StagedRowShape[],
): T[] {
	const kept = changes
		.filter((c) => isStagedDecision(c.decision))
		.map(stagedComponentOf)
		.filter((component) => !boardRows.some((row) => rowIsComponent(row, component)));
	return staged.filter((row) => !kept.some((component) => rowIsComponent(row, component)));
}

/**
 * The accepted or edited changes of `changes` that a staged row in `staged` holds — the decisions
 * waiting in the staged changes rather than in anyone's draft — each with the rows it was found in.
 */
export function stagedDecisions<T extends StagedRowShape>(
	changes: readonly ProposalChange[],
	staged: readonly T[],
): { change: ProposalChange; rows: T[] }[] {
	return changes.flatMap((change) => {
		if (!isStagedDecision(change.decision)) return [];
		const component = stagedComponentOf(change);
		const rows = staged.filter((row) => rowIsComponent(row, component));
		return rows.length > 0 ? [{ change, rows }] : [];
	});
}

/** Who took a staged decision, as the board says it. */
export interface StagedDecider {
	/** Their name, or their email; null when it cannot be read. */
	name: string | null;
	/** Whether it was the person reading. */
	you: boolean;
	/** Whether it was taken through an agent. */
	agent: boolean;
}

/** A decision taken by the CLI or an agent and waiting in the staged changes, as the board shows it. */
export interface StagedProposalDecision {
	/** The change's key in the open proposal. */
	key: string;
	/** The environments it is staged in. */
	environment_ids: string[];
	/** Who decided it; null for a decision recorded before deciders were. */
	decider: StagedDecider | null;
}

/**
 * The changes to stage as a design fragment, one top-level entry per change key, so the board's
 * design checks (`assertDesignIdentitiesUsable`) read the cloud account each payload names and say
 * which change named it.
 */
export function stagedDesignOf(changes: readonly ProposalChange[]): Record<string, Record<string, unknown>> {
	return Object.fromEntries(changes.map((c) => [c.key, c.payload]));
}

/** Why decisions were not staged, beyond the contract's own refusals. */
export const PROPOSAL_STAGING_REFUSALS = ["unknown_environment", "not_placed"] as const;

/** One of {@link PROPOSAL_STAGING_REFUSALS}. */
export type ProposalStagingRefusal = (typeof PROPOSAL_STAGING_REFUSALS)[number];

/** Every reason a staged decision can be refused: the contract's, and staging's own. */
export type ProposalStagedRefusalReason = ProposalRefusalReason | ProposalStagingRefusal;

/** Where a staged call put its decisions. */
export interface ProposalStaging {
	/** The project the proposal is attached to; null for a proposal no project holds yet. */
	project_id: string | null;
	/** The environment the changes were staged in; null when nothing was staged. */
	environment_id: string | null;
	/** The keys of the changes this call staged. */
	staged: string[];
	/** The keys of the changes this call took back out of the staged changes. */
	unstaged: string[];
}

/** What a staged call came to: the changeset and where its decisions went, or the refusal. */
export type ProposalStagedResult =
	| { ok: true; changeset: ProposalChangeset; staging: ProposalStaging }
	| { ok: false; reason: ProposalStagedRefusalReason; key?: string };

/**
 * The sentence and next step for each refusal, for a reader at a terminal or an agent. The CODES are
 * the ones the board shows (lib/proposals/contract.ts); these words name the CLI command or MCP tool
 * that moves past each one.
 */
const REFUSAL_TEXT: Record<ProposalStagedRefusalReason, { message: string; next: string }> = {
	not_found: {
		message: "There is no open proposal there, or it is not one you can see.",
		next: "Scan the repository again, or check the project name.",
	},
	not_ready: {
		message: "The proposal has no changes to decide yet: its scan is still running, or it failed.",
		next: "Read the proposal again once the scan has finished.",
	},
	stale_revision: {
		message: "The proposal changed since you read it, so nothing was decided.",
		next: "Read the proposal again and decide at its new revision.",
	},
	unknown_change: {
		message: "The proposal has no change with that key, so nothing was decided.",
		next: "Read the proposal to see the keys of its changes.",
	},
	invalid_payload: {
		message: "The edited settings are not a valid configuration for that component, so nothing was decided.",
		next: "Correct the settings, or accept the change as proposed.",
	},
	base_moved: {
		message: "The design this proposal was made against has changed since, so nothing was decided.",
		next: "Scan the repository again, or set the proposal aside on the board.",
	},
	unusable_identity: {
		message: "That cloud account is not available to you here, so nothing was placed or decided.",
		next: "Place the proposal on one of your verified cloud accounts on a cloud this deployment offers, then decide again.",
	},
	unknown_environment: {
		message: "That environment is not one of this project's, so nothing was decided.",
		next: "Name one of the project's environments, or leave it out to use the default.",
	},
	not_placed: {
		message: "The proposal is not placed on a cloud account yet, so its changes cannot be staged.",
		next: "Place it on one of your cloud accounts first.",
	},
};

/** The sentence and the next step for a refusal. */
export function proposalRefusalText(reason: ProposalStagedRefusalReason): { message: string; next: string } {
	return REFUSAL_TEXT[reason];
}
