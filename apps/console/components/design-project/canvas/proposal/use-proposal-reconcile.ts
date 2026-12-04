"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Keeping the proposal's decisions in step with the draft's Undo, Redo and Discard (GIT-A3, #6874).
//
// Accepting a change is one undo step in the draft. Undo it, or Discard the draft, and the component
// leaves the board — so the change is undecided again, and its decision on the server goes back to
// pending; redo it and it is accepted again. The draft's history knows nothing of the proposal, so
// this watches the two side by side and records the difference, as ONE call per difference found.
//
// Only for changes THIS tab accepted (proposal-session.ts), and only for new, named components: their
// presence in the draft is a fact the draft can answer. An edit or a singleton's settings cannot be
// told from a later hand edit, so those are left as decided.

import { useEffect, useRef } from "react";
import { useDesignNodes } from "@/lib/canvas/store/use-board";
import { SINGLETON_KINDS } from "../graph/node-registry";
import { draftHolds, kindOfChange } from "./proposal-model";
import { acceptedHere } from "./proposal-session";
import { useProjectProposal } from "./use-project-proposal";
import { type BoardDecisionEntry, useProposalDecisions } from "./use-proposal-decisions";

/** Records an undo, redo or discard of an accepted change on the proposal. Renders nothing. */
export function useProposalReconcile(projectId: string): void {
	const view = useProjectProposal(projectId);
	const designNodes = useDesignNodes();
	const { decideMany, pending } = useProposalDecisions(projectId);
	const busy = useRef(false);

	useEffect(() => {
		if (view?.state !== "ready" || pending || busy.current) return;
		const changeset = view.changeset;
		const entries = changeset.changes.flatMap((change): BoardDecisionEntry[] => {
			const kind = kindOfChange(change);
			if (change.op !== "CREATE" || kind === null || SINGLETON_KINDS.includes(kind)) return [];
			if (!acceptedHere(changeset.proposal_id, change.key)) return [];
			const held = draftHolds(change, designNodes);
			if (change.decision === "accepted" && !held) return [{ change, decision: "pending" }];
			if (change.decision === "pending" && held) return [{ change, decision: "accepted" }];
			return [];
		});
		if (entries.length === 0) return;
		busy.current = true;
		void decideMany(changeset, entries, { draft: false }).finally(() => {
			busy.current = false;
		});
	}, [view, designNodes, pending, decideMany]);
}
