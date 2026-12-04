"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Taking a decision on a proposed change from the board (GIT-A3, #6874).
//
// THE SERVER DECIDES FIRST, THE DRAFT FOLLOWS. Accepting asks the proposal server to record the
// decision; only when it answers with the changeset at its new revision is the change applied to the
// draft, as ONE undo step (ruling M-3). So a refusal — the proposal moved on, the change is gone —
// leaves the draft untouched, and a decision the board shows is always one the row holds, which is
// what lets a reload, another tab or another person see the same proposal.
//
// A STALE REVISION IS RETRIED ONCE. Another tab, or a re-placement, moved the changeset on while this
// one was open. The proposal is read again and the same decision is taken again at the new revision
// when it still applies (the same key, still undecided); otherwise the person is told why.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { decideProposalChangeAction } from "@/app/server/actions/proposals";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import type {
	DecideProposalChangeInput,
	ProposalChange,
	ProposalChangeResult,
	ProposalChangeset,
	ProposalRefusalReason,
} from "@/lib/proposals/contract";
import { applyToDraft, type DraftWriter } from "./proposal-model";
import { projectProposalQuery, writeChangeset } from "./use-project-proposal";

/** The decisions a person takes on one change from the board. */
export type BoardDecision = "accepted" | "rejected" | "pending";

/** The sentence for each refusal, said where the decision was taken. */
const REFUSAL_SENTENCE: Record<ProposalRefusalReason, string> = {
	not_found: "This proposal was closed or set aside, so nothing was decided.",
	not_ready: "The proposal is being read again, so nothing was decided. Try again in a moment.",
	stale_revision: "This change was decided elsewhere while you were looking at it. The proposal now shows where it stands.",
	unknown_change: "This change is no longer part of the proposal.",
	invalid_payload: "These settings are not a valid configuration for this component, so nothing was decided.",
	base_moved: "The design this proposal was made against has changed since, so nothing was decided. Scan again, or set the proposal aside.",
	unusable_identity: "That cloud account cannot be used for this project, so nothing was decided.",
};

/** The sentence for a change accepted on the server that the draft had nothing to apply to. */
const NOTHING_TO_APPLY =
	"The decision was recorded, but the design no longer has the component this change is about, so the draft is unchanged.";

/** What a decision came to, for the panel to say. */
export type DecisionOutcome = { ok: true } | { ok: false; sentence: string };

/**
 * The board's decision on one change, through the proposal server. Returns `decide` and the last
 * outcome's sentence; `pending` is true while a call is in flight.
 */
export function useProposalDecisions(projectId: string) {
	const board = useBoard();
	const client = useQueryClient();
	const [message, setMessage] = useState<string | null>(null);
	const proposalKey = projectProposalQuery(projectId).queryKey;
	const mutation = useActionMutation(decideProposalChangeAction, { invalidates: [proposalKey] });

	/** The changeset the cache holds now, for a retry at its revision. */
	const cached = useCallback(async (): Promise<ProposalChangeset | null> => {
		const fresh = await client.fetchQuery({ ...projectProposalQuery(projectId), staleTime: 0 });
		return fresh.proposal?.state === "ready" ? fresh.proposal.changeset : null;
	}, [client, projectId]);

	/** One call to the server, and the changeset written back into the cache on success. */
	const call = useCallback(
		async (input: DecideProposalChangeInput): Promise<ProposalChangeResult> => {
			const result = await mutation.mutateAsync(input);
			if (result.ok) writeChangeset(client, projectId, result.changeset);
			return result;
		},
		[mutation, client, projectId],
	);

	const decide = useCallback(
		async (changeset: ProposalChangeset, change: ProposalChange, decision: BoardDecision): Promise<DecisionOutcome> => {
			setMessage(null);
			const input = (revision: number): DecideProposalChangeInput => ({
				proposal_id: changeset.proposal_id,
				revision,
				key: change.key,
				decision,
			});
			let result: ProposalChangeResult;
			try {
				result = await call(input(changeset.revision));
				if (!result.ok && result.reason === "stale_revision") {
					const now = await cached();
					const still = now?.changes.find((c) => c.key === change.key);
					if (now && still?.decision === "pending" && decision !== "pending") {
						result = await call(input(now.revision));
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
			if (decision !== "accepted") return { ok: true };
			const identityId = result.changeset.placement?.identity_id ?? null;
			const provider = result.changeset.placement?.provider ?? null;
			const writer: DraftWriter = {
				designNodes: () => board.document.getState().designNodes,
				addNodeWithConfig: (kind, config, id) => {
					board.document.getState().addNodeWithConfig(kind, config, id, undefined, provider);
				},
				updateNodeConfig: (id, patch) => board.document.getState().updateNodeConfig(id, patch),
				removeNodes: (ids) => {
					board.document.getState().removeNodes(ids);
				},
			};
			// Asked first with a writer that writes nothing, so a change with nothing to apply to is not
			// an undo step that changes nothing.
			const noop: DraftWriter = { ...writer, addNodeWithConfig: () => {}, updateNodeConfig: () => {}, removeNodes: () => {} };
			if (!applyToDraft(change, identityId, noop)) {
				setMessage(NOTHING_TO_APPLY);
				return { ok: false, sentence: NOTHING_TO_APPLY };
			}
			board.document.getState().transact("proposal", () => {
				applyToDraft(change, identityId, writer);
			});
			return { ok: true };
		},
		[board, call, cached],
	);

	return { decide, pending: mutation.isPending, message, clearMessage: () => setMessage(null) };
}
