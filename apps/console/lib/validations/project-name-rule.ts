// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The content half of the project NAME rule, shared by every schema that accepts one (create,
// rename, duplicate, the CLI body). The predicate is `projectNameProblem` (lib/utils/slugify.ts),
// mirrored in Go by `names.ProjectNameProblem`; this module only words it and attaches it to zod.

import type { z } from "zod";
import { projectNameProblem } from "@/lib/utils/slugify";

/** The sentence for a name with an invisible or control character in it. */
export const PROJECT_NAME_INVISIBLE_MESSAGE = "Remove the invisible or control characters from the name.";

/** The sentence for a name that gives the project no address. It names `PROJECT_ADDRESS_SCRIPTS`;
 *  written out so the Bulgarian map (i18n/validation-messages.ts) can be checked against it. */
export const PROJECT_NAME_NO_ADDRESS_MESSAGE =
	"Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address.";

/** The sentences a schema shows; a translated form passes its own. */
export interface ProjectNameMessages {
	invisible: string;
	noAddress: string;
}

/**
 * A zod `superRefine` callback for a project name already normalized (`.normalize("NFC").trim()`)
 * and length-checked: adds one issue when the content rule refuses it. An empty name is the
 * schema's `min(1)` to word, so it is not repeated here.
 */
export function refineProjectName(
	messages: ProjectNameMessages = {
		invisible: PROJECT_NAME_INVISIBLE_MESSAGE,
		noAddress: PROJECT_NAME_NO_ADDRESS_MESSAGE,
	},
): (value: string, ctx: z.RefinementCtx) => void {
	return (value, ctx) => {
		const problem = projectNameProblem(value);
		if (problem === "invisible") ctx.addIssue({ code: "custom", message: messages.invisible });
		else if (problem === "no-address") ctx.addIssue({ code: "custom", message: messages.noAddress });
	};
}
