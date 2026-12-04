// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A proposal as the surfaces outside the board read it (#8730): the CLI's `alethia proposal` and the
// MCP tools `read_proposal`, `decide_proposal_change` and `place_proposal`. One mapping, so the two
// cannot describe the same change differently. Pure: it reads no database.

import type { ProposalChange, ProposalView } from "./contract";

/** One proposed change, flattened for a reader that does not draw it. */
export interface ProposalChangeSummary {
	key: string;
	op: ProposalChange["op"];
	component_type: string;
	decision: ProposalChange["decision"];
	confidence: number;
	monthly_cost: number | null;
	cost_basis: "live" | "fallback" | null;
	reasons: number;
	verified_reasons: number;
	payload: Record<string, unknown>;
	decided_by: NonNullable<ProposalChange["decided_by"]> | null;
}

/** A change as {@link ProposalChangeSummary} states it. */
export function changeSummary(change: ProposalChange): ProposalChangeSummary {
	return {
		key: change.key,
		op: change.op,
		component_type: change.component_type,
		decision: change.decision,
		confidence: change.confidence,
		monthly_cost: change.cost?.monthly ?? null,
		cost_basis: change.cost?.basis ?? null,
		reasons: change.why.length,
		verified_reasons: change.why.filter((e) => e.verified).length,
		payload: change.payload,
		decided_by: change.decided_by ?? null,
	};
}

/** A proposal flattened for reading: `none` when there is no proposal to read. */
export interface ProposalSummary {
	state: "none" | ProposalView["state"];
	proposal_id: string | null;
	origin: ProposalView["origin"] | null;
	pending_scans: number | null;
	failure: string | null;
	revision: number | null;
	placement: { identity_id: string; provider: string; region: string } | null;
	changes: ProposalChangeSummary[];
}

/** The summary of `view`, or of no proposal at all. */
export function proposalSummary(view: ProposalView | null): ProposalSummary {
	const none: ProposalSummary = {
		state: "none",
		proposal_id: null,
		origin: null,
		pending_scans: null,
		failure: null,
		revision: null,
		placement: null,
		changes: [],
	};
	if (view === null) return none;
	const base = { ...none, state: view.state, proposal_id: view.proposal_id, origin: view.origin };
	switch (view.state) {
		case "scanning":
			return { ...base, pending_scans: view.pending_scans };
		case "failed":
			return { ...base, failure: view.failure };
		case "ready":
			return {
				...base,
				revision: view.changeset.revision,
				placement: view.changeset.placement,
				changes: view.changeset.changes.map(changeSummary),
			};
	}
}
