// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The footer's sentence (CP-13, CP-38): what Create will make from what the form holds now, said
// before the person presses it. Pure, so which sentence is said is decided once and tested alone.

/** Which sentence the footer says, and the values it is worded with. */
export type CreateSummary =
	| { key: "blank"; name: string }
	| { key: "onAccount"; name: string; account: string; region: string }
	| { key: "scanning"; name: string; account: string; region: string }
	| { key: "withProposal"; name: string; account: string; region: string; count: number }
	| { key: "noAccount"; name: string };

/** What the form holds, as far as the sentence needs it. */
export interface SummaryInput {
	/** The project's name, trimmed. */
	name: string;
	/** Whether the start provisions a cloud (every start but a blank project). */
	needsCloud: boolean;
	/** The chosen account's display name, or null when none is chosen. */
	account: string | null;
	region: string;
	/** For a repository start: whether a scan still runs, and the merged proposal's change count once ready. */
	scansRunning: boolean;
	proposedChanges: number | null;
}

/** The footer's sentence for `input`; null when there is no name to say it about. */
export function createSummary(input: SummaryInput): CreateSummary | null {
	const { name } = input;
	if (name === "") return null;
	if (!input.needsCloud) return { key: "blank", name };
	if (input.account === null) return { key: "noAccount", name };
	const where = { name, account: input.account, region: input.region };
	if (input.scansRunning) return { key: "scanning", ...where };
	if (input.proposedChanges !== null && input.proposedChanges > 0) {
		return { key: "withProposal", ...where, count: input.proposedChanges };
	}
	return { key: "onAccount", ...where };
}
