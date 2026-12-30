// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Describe it" (create-project SPEC §2, §3 "Describe → fields"): what the create screen sends to
// `proposeCreate` and what it gets back. Shared by the server action and the field, so the length
// rule and the answer's shape are written once. No server code: the client imports it.

import { z } from "zod";
import type { ProposalChangeset } from "@/lib/proposals/contract";

/** The longest description the field takes, and the model reads. */
export const DESCRIBE_MAX_CHARS = 2000;

/** The longest answer to the assistant's one question. */
const DESCRIBE_ANSWER_MAX_CHARS = 300;

/** What Fill in with nothing typed says (the field shows its own translation of it). */
export const DESCRIBE_EMPTY = "Describe what the project runs, or pick another way to start.";

/**
 * The parts of the world a description can place a project in. The same groups the create screen
 * deduces a region from (components/create-project/deduce.ts `RegionGroup`), so a place the
 * description names maps onto a region of whichever cloud is chosen.
 */
export const DESCRIBE_AREAS = ["Europe", "United States", "South America", "Asia Pacific"] as const;

/** One of {@link DESCRIBE_AREAS}. */
export type DescribeArea = (typeof DESCRIBE_AREAS)[number];

/** The input of `proposeCreate`: the description, and the answer to its one question when it asked one. */
export const proposeCreateSchema = z.object({
	prompt: z
		.string()
		.trim()
		.min(1, DESCRIBE_EMPTY)
		.max(DESCRIBE_MAX_CHARS, `Use ${DESCRIBE_MAX_CHARS} characters or fewer.`),
	answer: z.string().trim().min(1).max(DESCRIBE_ANSWER_MAX_CHARS).optional(),
});

/** See {@link proposeCreateSchema}. */
export type ProposeCreateInput = z.input<typeof proposeCreateSchema>;

/** One choice the assistant offers: the label on the radio, and the answer sent back when it is picked. */
export interface DescribeChoice {
	readonly label: string;
	readonly answer: string;
}

/** The one question the assistant may ask before it fills in the form. */
export interface DescribeQuestion {
	readonly text: string;
	readonly choices: readonly DescribeChoice[];
}

/**
 * What Fill in answers:
 *   - `question`: one question with two or three choices; picking one fills in.
 *   - `unclear`: the text does not describe something to run; the field asks for a description.
 *   - `out_of_ai`: the AI budget is spent until `resetAt` (null: only buying credits helps).
 *   - `filled`: a stored proposal (origin `agent`) and what the form takes from the description —
 *     the name, and the part of the world the description places it in with the words that say so.
 *     `checked` is true when the board's own design validator accepted what was proposed.
 */
export type ProposeCreateOutcome =
	| { kind: "question"; question: DescribeQuestion }
	| { kind: "unclear" }
	| { kind: "out_of_ai"; resetAt: string | null }
	| {
			kind: "filled";
			proposalId: string;
			name: string;
			area: DescribeArea | null;
			areaQuote: string | null;
			changeset: ProposalChangeset;
			checked: boolean;
	  };
