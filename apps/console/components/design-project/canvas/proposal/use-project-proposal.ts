"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The proposal open on a project, read where it lives: the `proposals.forProject` GET procedure
// (GIT-A3, #6874). Every part of the board that shows the proposal — its cards, the notice, the
// inspector — reads this one query, so they cannot disagree, and a decision answers with the
// changeset at its new revision, which is written straight back into it.

import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ProjectLanding, ProposalChangeset, ProposalView } from "@/lib/proposals/contract";
import type { StagedProposalDecision } from "@/lib/proposals/stage";
import { useDesignNodes } from "@/lib/canvas/store/use-board";
import { orpc } from "@/lib/rpc/client";
import type { CanvasNode } from "../graph/types";
import { kindOfChange, proposalNodeId, proposedCards, stagedCards } from "./proposal-model";

/** The query options of a project's open proposal. */
export function projectProposalQuery(projectId: string) {
	return orpc.proposals.forProject.queryOptions({ input: { projectId } });
}

/** What the board knows about the proposal: `undefined` while it is read, null when there is none. */
export function useProjectProposal(projectId: string, enabled = true): ProposalView | null | undefined {
	const query = useQuery({ ...projectProposalQuery(projectId), enabled });
	if (!enabled) return null;
	if (query.data !== undefined) return query.data.proposal;
	// A read that failed is said as "no proposal" here; the notice has its own failure sentence for
	// a scan, and a transport failure is the query layer's to retry, not the board's to show.
	return query.error ? null : undefined;
}

/**
 * Whether the project still lands as the create that made it (the board's landing notice), read
 * with the proposal in the same query: `undefined` while it is read, `not_new` for an answer without it.
 */
export function useProjectLanding(projectId: string): ProjectLanding | undefined {
	const query = useQuery(projectProposalQuery(projectId));
	if (query.data !== undefined) return query.data.landing ?? NOT_NEW;
	return query.error ? NOT_NEW : undefined;
}

/** The landing that says nothing about a create. */
const NOT_NEW: ProjectLanding = { state: "not_new" };

/** No staged decisions: the answer while the proposal is read, and for none. */
const NONE_STAGED: readonly StagedProposalDecision[] = [];

/**
 * The decisions the CLI or an agent staged on the project's open proposal (#8826): changes decided
 * elsewhere, which the board draws as decided and names who decided them. Read with the proposal, in
 * the same query, so the two cannot disagree.
 */
export function useStagedDecisions(projectId: string, enabled = true): readonly StagedProposalDecision[] {
	const query = useQuery({ ...projectProposalQuery(projectId), enabled });
	return (enabled && query.data?.staged) || NONE_STAGED;
}

/** Writes a changeset a decision answered with into the cached proposal, so every reader sees it at once. */
export function writeChangeset(client: QueryClient, projectId: string, changeset: ProposalChangeset): void {
	client.setQueryData(projectProposalQuery(projectId).queryKey, (old) => {
		if (!old?.proposal || old.proposal.proposal_id !== changeset.proposal_id) return old;
		const { proposal_id, origin } = old.proposal;
		return { ...old, proposal: { state: "ready" as const, proposal_id, origin, changeset } };
	});
}

/** Where the n-th proposed card sits until someone moves it: a band of four above the design. */
function defaultPosition(index: number) {
	return { x: 120 + (index % 4) * 260, y: -240 - Math.floor(index / 4) * 170 };
}

/**
 * The proposed cards, as board nodes: one per undecided change that has a card and that the draft
 * does not already hold, and one per change the CLI or an agent accepted and staged that the draft does
 * not hold yet (#8826), drawn as decided. Never written into the draft; a refetch refreshes them and never moves one
 * a person dragged (positions live in the document, as for every out-of-band card).
 */
export function proposalCardNodes(
	view: ProposalView | null | undefined,
	designNodes: readonly CanvasNode[],
	staged: readonly StagedProposalDecision[] = NONE_STAGED,
): CanvasNode[] {
	if (view?.state !== "ready") return [];
	const { changeset } = view;
	const cards = [
		...proposedCards(changeset, designNodes).map((change) => ({ change, staged: undefined })),
		...stagedCards(changeset, staged, designNodes),
	];
	return cards.map(({ change, staged: decision }, i) => ({
		id: proposalNodeId(change.key),
		type: "proposal",
		deletable: false,
		position: defaultPosition(i),
		data: {
			kind: "proposal",
			config: {
				proposalId: changeset.proposal_id,
				revision: changeset.revision,
				origin: view.origin,
				mappedKind: kindOfChange(change),
				change,
				...(decision ? { staged: decision } : {}),
			},
			cloud_identity_id: changeset.placement?.identity_id ?? null,
			provider: changeset.placement?.provider ?? null,
		},
	}));
}

/** The board's proposed cards for a project; none when `enabled` is false. */
export function useProposalCardNodes(projectId: string, enabled: boolean): CanvasNode[] {
	const view = useProjectProposal(projectId, enabled);
	const staged = useStagedDecisions(projectId, enabled);
	const designNodes = useDesignNodes();
	return useMemo(() => proposalCardNodes(view, designNodes, staged), [view, designNodes, staged]);
}
