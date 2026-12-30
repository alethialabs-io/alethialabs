// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the create form says about a project name (CP-29..34): one wording per rule, the free name it
// offers when the name is taken, and whether the address is the name's Latin spelling. Pure, so each
// sentence is decided once and tested without the screen.

import { PROJECT_NAME_MAX_LENGTH } from "@/lib/validations/project-form.schema";
import { normalizeProjectName, projectNameProblem } from "@/lib/utils/slugify";

/** Which sentence the name field shows, and the values it is worded with. */
export type NameProblem =
	| { key: "empty" }
	| { key: "tooLong"; count: number }
	| { key: "invisible" }
	| { key: "noLetter"; name: string }
	| { key: "noAddress" };

/** A letter or a digit in any script. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** A letter the address spells in Latin. */
const NON_LATIN_LETTER = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

/**
 * The rule a name breaks, or null when it breaks none. A name with no letter or digit at all is told
 * so in those words; one whose letters are all in a script the address cannot spell (Chinese, Arabic)
 * is told which scripts give an address.
 */
export function nameProblem(raw: string): NameProblem | null {
	const name = normalizeProjectName(raw);
	if (name === "") return { key: "empty" };
	if (name.length > PROJECT_NAME_MAX_LENGTH) return { key: "tooLong", count: name.length };
	const problem = projectNameProblem(name);
	if (problem === "invisible") return { key: "invisible" };
	if (problem === "no-address") return LETTER_OR_DIGIT.test(name) ? { key: "noAddress" } : { key: "noLetter", name };
	return null;
}

/**
 * The name offered when `raw` is taken: `raw-2`, else the next number no project in the org holds,
 * compared the way names are (case-insensitively). Cut so the result stays within the length rule.
 */
export function freeNameFor(raw: string, taken: readonly string[]): string {
	const name = normalizeProjectName(raw);
	const used = new Set(taken.map((t) => normalizeProjectName(t).toLowerCase()));
	for (let n = 2; ; n++) {
		const suffix = `-${n}`;
		const candidate = `${name.slice(0, PROJECT_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
		if (!used.has(candidate.toLowerCase())) return candidate;
	}
}

/** Whether the address is the name's Latin spelling, so the field says so beside it. */
export function spellsInLatin(raw: string): boolean {
	return NON_LATIN_LETTER.test(raw);
}
