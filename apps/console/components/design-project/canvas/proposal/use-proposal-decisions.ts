"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Taking decisions on proposed changes from the board (GIT-A3, #6874).
//
// THE SERVER DECIDES FIRST, THE DRAFT FOLLOWS. Accepting asks the proposal server to record the
// decision; only when it answers with the changeset at its new revision is the change applied to the
// draft, as ONE undo step (ruling M-3). So a refusal — the proposal moved on, the change is gone —
// leaves the draft untouched, and a decision the board shows is always one the row holds, which is
// what lets a reload, another tab or another person see the same proposal.
//
// ONE ACTION, ONE CALL, ONE UNDO STEP. Every decision goes through the batch call, so "Accept all" is
// one write at one revision and one undo entry on the board, exactly like accepting one change.
//
// A STALE REVISION IS RETRIED ONCE. Another tab, or a re-placement, moved the changeset on while this
// one was open. The proposal is read again and the decisions that still apply (the same key, still
// where it was) are taken again at the new revision; if none does, the person is told why.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { decideProposalChangesAction } from "@/app/server/actions/proposals";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import type {
	DecideProposalChangesInput,
	ProposalChange,
	ProposalChangeResult,
	ProposalChangeset,
	ProposalRefusalReason,
} from "@/lib/proposals/contract";
import { SINGLETON_KINDS } from "../graph/node-registry";
import { applyToDraft, type DraftWriter, draftNodeFor } from "./proposal-model";
import { rememberAccepted } from "./proposal-session";
import { projectProposalQuery, writeChangeset } from "./use-project-proposal";

/** The decisions a person takes on a change from the board. `pending` takes one back. */
export type BoardDecision = "accepted" | "rejected" | "pending";

/** One decision to take: the change as the board saw it, and what was decided. */
export interface BoardDecisionEntry {
	change: ProposalChange;
	decision: BoardDecision;
}

/** The sentence for each refusal, said where the decision was taken. */
const REFUSAL_SENTENCE: Record<ProposalRefusalReason, string> = {
	not_found: "This proposal was closed or set aside, so nothing was decided.",
	not_ready: "The proposal is being read again, so nothing was decided. Try again in a moment.",
	stale_revision: "This change was decided elsewhere while you were looking at it. The proposal now shows where it stands.",
	unknown_change: "This change is no longer part of the proposal.",
	invalid_payload: "These settings are not valid for this component, so nothing was decided.",
	base_moved: "The design this proposal was made against has changed since, so nothing was decided. Scan again, or set the proposal aside.",
	unusable_identity: "That cloud account cannot be used for this project, so nothing was decided.",
};

/** The sentence for a refusal of the proposal contract, said where the action was taken. */
export function refusalSentence(reason: ProposalRefusalReason): string {
	return REFUSAL_SENTENCE[reason];
}

/** The sentence for an accepted change the draft had nothing to apply to. */
const NOTHING_TO_APPLY =
	"The decision was recorded, but the design no longer has the component this change is about, so the draft is unchanged.";

/** What a decision came to, for the panel to say. */
export type DecisionOutcome = { ok: true } | { ok: false; sentence: string };

/** Whether a decision still applies to a change as the server now holds it. */
function stillApplies(entry: BoardDecisionEntry, now: ProposalChange | undefined): boolean {
	if (!now) return false;
	return entry.decision === "pending" ? now.decision !== "pending" : now.decision === "pending";
}

/** The batch input for `entries` at `revision`. */
function batchInput(proposalId: string, revision: number, entries: readonly BoardDecisionEntry[]): DecideProposalChangesInput {
	return {
		proposal_id: proposalId,
		revision,
		decisions: entries.map((e) => ({ key: e.change.key, decision: e.decision })),
	};
}

/**
 * The board's decisions, through the proposal server. `decideMany` takes several as one action
 * (`draft: false` records them without touching the draft); `decide` takes one. `message` is the last refusal's sentence; `pending` is true while a call is
 * in flight. Taking an accepted CREATE back (`pending`) also takes its component out of the draft,
 * in the same undo step.
 */
export function useProposalDecisions(projectId: string) {
	const board = useBoard();
	const client = useQueryClient();
	const [message, setMessage] = useState<string | null>(null);
	const proposalKey = projectProposalQuery(projectId).queryKey;
	const mutation = useActionMutation(decideProposalChangesAction, { invalidates: [proposalKey] });

	/** The changeset as the server holds it now, for a retry at its revision. */
	const fresh = useCallback(async (): Promise<ProposalChangeset | null> => {
		const read = await client.fetchQuery({ ...projectProposalQuery(projectId), staleTime: 0 });
		return read.proposal?.state === "ready" ? read.proposal.changeset : null;
	}, [client, projectId]);

	/** One call to the server, and the changeset written back into the cache on success. */
	const call = useCallback(
		async (input: DecideProposalChangesInput): Promise<ProposalChangeResult> => {
			const result = await mutation.mutateAsync(input);
			if (result.ok) writeChangeset(client, projectId, result.changeset);
			return result;
		},
		[mutation, client, projectId],
	);

	/** Applies what was decided to the draft, as one undo step — or none, when nothing changes. */
	const applyAll = useCallback(
		(changeset: ProposalChangeset, entries: readonly BoardDecisionEntry[]): boolean => {
			const identityId = changeset.placement?.identity_id ?? null;
			const provider = changeset.placement?.provider ?? null;
			const doc = () => board.document.getState();
			const writer: DraftWriter = {
				designNodes: () => doc().designNodes,
				addNodeWithConfig: (kind, config, id) => {
					doc().addNodeWithConfig(kind, config, id, undefined, provider);
				},
				updateNodeConfig: (id, patch) => doc().updateNodeConfig(id, patch),
				removeNodes: (ids) => {
					doc().removeNodes(ids);
				},
			};
			const accepted = entries.filter((e) => e.decision === "accepted");
			// Taking back an accepted NEW component takes it out of the draft. Any other take-back leaves
			// the draft as it is: an edit cannot be told apart from a later one by hand, and Discard in
			// the bar is the way to drop those.
			const takenBack = entries.flatMap((e) => {
				if (e.decision !== "pending" || e.change.op !== "CREATE" || e.change.decision === "rejected") return [];
				const node = draftNodeFor(e.change, doc().designNodes);
				return node && !SINGLETON_KINDS.includes(node.data.kind) ? [node] : [];
			});
			// Asked first with a writer that writes nothing, so an action with nothing to apply is not an
			// undo step that changes nothing.
			const noop: DraftWriter = { ...writer, addNodeWithConfig: () => {}, updateNodeConfig: () => {}, removeNodes: () => {} };
			const applicable = accepted.filter((e) => applyToDraft(e.change, identityId, noop));
			if (applicable.length === 0 && takenBack.length === 0) return accepted.length === 0;
			doc().transact("proposal", () => {
				for (const e of applicable) applyToDraft(e.change, identityId, writer);
				if (takenBack.length > 0) doc().removeNodes(takenBack.map((n) => n.id));
			});
			for (const e of applicable) rememberAccepted(changeset.proposal_id, e.change.key);
			return applicable.length === accepted.length;
		},
		[board],
	);

	const decideMany = useCallback(
		async (
			changeset: ProposalChangeset,
			entries: readonly BoardDecisionEntry[],
			options: { draft?: boolean } = {},
		): Promise<DecisionOutcome> => {
			setMessage(null);
			if (entries.length === 0) return { ok: true };
			let taken = entries;
			let result: ProposalChangeResult;
			try {
				result = await call(batchInput(changeset.proposal_id, changeset.revision, taken));
				if (!result.ok && result.reason === "stale_revision") {
					const now = await fresh();
					if (now) {
						taken = entries.filter((e) => stillApplies(e, now.changes.find((c) => c.key === e.change.key)));
						if (taken.length > 0) result = await call(batchInput(now.proposal_id, now.revision, taken));
					}
				}
			} catch {
				// The mutation layer has already told the person (a toast for a denial or a failure).
				return { ok: false, sentence: "" };
			}
			if (!result.ok) {
				const sentence = REFUSAL_SENTENCE[result.reason];
				setMessage(sentence);
				return { ok: false, sentence };
			}
			// `draft: false` records decisions about what the draft ALREADY did (an undo, a redo, a
			// discard), so there is nothing to apply.
			if (options.draft === false) return { ok: true };
			if (!applyAll(result.changeset, taken)) {
				setMessage(NOTHING_TO_APPLY);
				return { ok: false, sentence: NOTHING_TO_APPLY };
			}
			return { ok: true };
		},
		[call, fresh, applyAll],
	);

	const decide = useCallback(
		(changeset: ProposalChangeset, change: ProposalChange, decision: BoardDecision) =>
			decideMany(changeset, [{ change, decision }]),
		[decideMany],
	);

	/**
	 * Takes a change decided elsewhere — accepted by the CLI or an agent and staged (#8826) — into the
	 * draft, as one undo step, without deciding it again: the decision is already recorded. Saving the
	 * draft then speaks for its component, which is what takes the staged row over.
	 */
	const adopt = useCallback(
		(changeset: ProposalChangeset, change: ProposalChange): DecisionOutcome => {
			setMessage(null);
			if (applyAll(changeset, [{ change, decision: "accepted" }])) return { ok: true };
			setMessage(NOTHING_TO_APPLY);
			return { ok: false, sentence: NOTHING_TO_APPLY };
		},
		[applyAll],
	);

	return { decide, decideMany, adopt, pending: mutation.isPending, message };
}
