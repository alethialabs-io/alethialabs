"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE BOARD'S PROPOSAL DECISIONS, ON THE MUTATION CONTRACT (ADR 0005 §D4, GIT-A3 #6874).
//
// Each action is the board's door to one call of the proposal server (lib/proposals/server.ts), which
// holds every rule: who may decide, the revision check, the advisory lock, what an edit may hold. A
// later CLI or agent surface decides through those same functions in its own shape; nothing here is
// board-only except the wrapping.
//
// A REFUSAL OF THE PROPOSAL CONTRACT IS AN ANSWER, NOT AN ERROR. `stale_revision`, `unknown_change`,
// `invalid_payload` and the rest come back as the data of a successful action (`ok: false` with its
// `reason`), because each has its own treatment on the board — a stale revision is re-read and retried
// once, an invalid payload is put under its field — and none of them is a toast. Only a permission
// denial (`forbidden`) and an unexpected failure travel as the action's own error.
//
// Each is a plain async function whose body builds its contract inline, so the action-boundary guard
// (scripts/check-action-boundary.mjs) follows it to the server function and on to its actor.

import type { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import {
	attachDescribedProposalSchema,
	attachScanProposalSchema,
	checkDescribedProposalSchema,
	decideProposalChangeSchema,
	decideProposalChangesSchema,
	placeProposalSchema,
	setProposalAsideSchema,
} from "@/lib/proposals/contract";
import {
	attachDescribedProposal,
	attachScanProposal,
	checkDescribedProposal,
	decideProposalChange,
	decideProposalChanges,
	placeProposal,
	setProposalAside,
} from "@/lib/proposals/server";

/** Records one decision on one proposed change; answers the changeset at its new revision, or the refusal. */
export async function decideProposalChangeAction(raw: z.input<typeof decideProposalChangeSchema>) {
	return defineAction({
		input: decideProposalChangeSchema,
		run: ({ input }) => decideProposalChange(input),
	})(raw);
}

/** Records several decisions at one revision, all or none ("Accept all", Discard). */
export async function decideProposalChangesAction(raw: z.input<typeof decideProposalChangesSchema>) {
	return defineAction({
		input: decideProposalChangesSchema,
		run: ({ input }) => decideProposalChanges(input),
	})(raw);
}

/** Re-materialises a proposal for another cloud account and region: prices again, never scans again. */
export async function placeProposalAction(raw: z.input<typeof placeProposalSchema>) {
	return defineAction({
		input: placeProposalSchema,
		run: ({ input }) => placeProposal(input),
	})(raw);
}

/** Sets a proposal aside: closed, no longer drawn, its decisions kept on the row. */
export async function setProposalAsideAction(raw: z.input<typeof setProposalAsideSchema>) {
	return defineAction({
		input: setProposalAsideSchema,
		run: ({ input }) => setProposalAside(input),
	})(raw);
}

/**
 * Attaches the proposal for the create screen's scans to the project it just created (GIT-A2): in
 * whatever state the scans are in, placed where the person chose once it is ready.
 */
export async function attachScanProposalAction(raw: z.input<typeof attachScanProposalSchema>) {
	return defineAction({
		input: attachScanProposalSchema,
		run: ({ input }) => attachScanProposal(input),
	})(raw);
}

/**
 * Whether the proposal the create screen's description made (Describe it) can still be attached:
 * asked before the project is made, so an expired one is said in place and nothing is created.
 */
export async function checkDescribedProposalAction(raw: z.input<typeof checkDescribedProposalSchema>) {
	return defineAction({
		input: checkDescribedProposalSchema,
		run: ({ input }) => checkDescribedProposal(input),
	})(raw);
}

/**
 * Attaches the proposal the create screen's description made (Describe it) to the project it just
 * created, by the proposal's id, placed where the person chose. Only the caller's own unattached one.
 */
export async function attachDescribedProposalAction(raw: z.input<typeof attachDescribedProposalSchema>) {
	return defineAction({
		input: attachDescribedProposalSchema,
		run: ({ input }) => attachDescribedProposal(input),
	})(raw);
}
