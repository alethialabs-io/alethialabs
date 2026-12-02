// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHY A CHANGE PULL REQUEST WAS NOT STARTED, in words, for the surfaces that are not the board: the
// CLI route (`alethia changes open-pr`) and the MCP tool (`open_change_pull_request`). Both answer
// the same refusal with the same sentence, so a terminal and an agent never disagree about why.
//
// The record is keyed by EVERY refusal (`CHANGE_PULL_REQUEST_REFUSALS`), so a refusal added to the
// writer without a sentence here is a type error, not a blank message.

import type { ChangePullRequestRefusal } from "./outcome";

/** One refusal's sentence, and the next step a person can take. */
export interface ChangeRefusalText {
	message: string;
	hint: string | null;
}

/** The sentence and next step of each refusal. `kinds`, when given, is appended to the message. */
const TEXT: { readonly [R in ChangePullRequestRefusal]: ChangeRefusalText } = {
	not_found: { message: "Project not found.", hint: null },
	not_git_managed: {
		message: "This project is not git-managed: its staged changes are applied from the console, not proposed as a pull request.",
		hint: "Switch the project to git mode in its settings, or apply the staged changes in the console.",
	},
	repository_not_available: {
		message: "The project's design repository is not available: it was removed, or the GitHub App installation is not active.",
		hint: "Reconnect the repository in the project's settings.",
	},
	not_synced: {
		message: "The project has not synced its design file yet, so there is no file to change.",
		hint: "Wait for the first sync of alethia.yaml to finish, then try again.",
	},
	nothing_staged: {
		message: "Nothing is staged in this project, so there is nothing to propose.",
		hint: "Stage a change on the project's board first.",
	},
	unsupported_component: {
		message: "A staged change is of a kind the design file has no section for.",
		hint: "Discard that staged change, or make it in alethia.yaml directly.",
	},
	unknown_environment: {
		message: "A staged change targets an environment the project no longer has.",
		hint: "Discard the staged changes of that environment.",
	},
	invalid_staged_row: {
		message: "A staged change has no name, and its kind needs one.",
		hint: "Discard that staged change and stage it again with a name.",
	},
	base_moved: {
		message: "The design file moved since the project last synced from it. Nothing was written.",
		hint: "Wait for the sync of the new file to finish, then try again.",
	},
	component_conflict: {
		message: "The open change pull request and the synced design file both change the same components.",
		hint: "Re-stage or discard the staged changes of those components, then try again.",
	},
	target_moved: {
		message: "The project's design repository, branch or path changed while a change pull request is open on the old one.",
		hint: "Close the old pull request, then try again.",
	},
	render_failed: {
		message: "Rendering the design file failed.",
		hint: "Read the render job's logs, then try again.",
	},
	github_unavailable: {
		message: "GitHub could not be reached, or refused the commit.",
		hint: "Try again in a moment.",
	},
};

/**
 * The sentence and next step for `reason`. `kinds` (the components that conflict, or the target
 * parts that moved) is named in the message when there are any.
 */
export function changeRefusalText(reason: ChangePullRequestRefusal, kinds?: readonly string[]): ChangeRefusalText {
	const text = TEXT[reason];
	if (!kinds || kinds.length === 0) return text;
	return { message: `${text.message} (${kinds.join(", ")})`, hint: text.hint };
}
