// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The git wave's Postgres enums (GIT-S1) restate vocabularies that seam GIT-S2 landed first in
// lib/proposals/contract.ts. The schema does not import them — that module is app code and
// drizzle-kit loads the schema on its own — so nothing but this file stops the two copies drifting.
// A value added to one side only is a proposal the app can describe and the database refuses, or a
// state the database holds that no reader handles.
//
// Compared IN ORDER where both sides are lists: Postgres enum order is the sort order, and a
// reordering is a real change.

import { describe, expect, it } from "vitest";
import { changeOp, designProposalOrigin, designProposalStatus } from "@/lib/db/schema";
import { PROPOSAL_CHANGE_OPS, PROPOSAL_ORIGINS, type ProposalView } from "@/lib/proposals/contract";

/** Every state a reader of a proposal is shown. Typed so a state added to `ProposalView` fails here. */
const VIEW_STATES: Record<ProposalView["state"], true> = { scanning: true, failed: true, ready: true };

describe("git wave enums match the proposal contract", () => {
	it("design_proposal_origin is PROPOSAL_ORIGINS", () => {
		expect(designProposalOrigin.enumValues).toEqual([...PROPOSAL_ORIGINS]);
	});

	it("change_op is PROPOSAL_CHANGE_OPS, so an accepted change stages without translation", () => {
		expect(changeOp.enumValues).toEqual([...PROPOSAL_CHANGE_OPS]);
	});

	it("design_proposal_status holds every state a reader is shown, and one more: closed", () => {
		const stored = new Set<string>(designProposalStatus.enumValues);
		expect(Object.keys(VIEW_STATES).filter((state) => !stored.has(state))).toEqual([]);
		expect([...stored].filter((s) => !Object.hasOwn(VIEW_STATES, s))).toEqual(["closed"]);
	});
});
