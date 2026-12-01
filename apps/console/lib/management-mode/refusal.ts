// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE REFUSAL A GIT-MANAGED PROJECT GIVES A COMPONENT WRITE (git wave spec 4.3, decision M18).
//
// It is an `ActionRefusal` of kind `conflict`, so every surface that already knows the mutation
// contract renders it without a new branch: `defineAction` answers `{ kind: "conflict", code }`, the
// canvas's `refusingCanvasWrite` passes it through untouched, and the CLI routes that map a conflict
// refusal to 409 do so. The `code` is what a client branches on — never the sentence.

import { ActionRefusal } from "@/lib/actions/result";

/** The machine-readable reason a component write was refused because the project is git-managed. */
export const GIT_MANAGED_REFUSAL_CODE = "git_managed";

/** Where a git-managed project's design lives: the file the sync reads, and the commit it last read. */
export interface GitManagedDesign {
	/** `owner/name` of the design repository, or null when this actor cannot see its row. */
	repo: string | null;
	branch: string;
	path: string;
	lastSyncedSha: string | null;
}

/**
 * The sentence a refused write shows, verbatim, to the person or pipeline that tried it. It names
 * the file that holds the design and the next step (a pull request); it says staging still works,
 * because that is the console's way to open one.
 */
function gitManagedRefusalMessage(design: GitManagedDesign): string {
	const where = design.repo ? `${design.repo}@${design.branch}` : `the ${design.branch} branch of its repository`;
	return (
		`This project is managed in git: its design is ${design.path} on ${where}, and only the sync ` +
		"that follows a push to that branch writes its components. Change the file with a pull request. " +
		"Staged changes are still accepted."
	);
}

/** A component write refused because the project's design is owned by its repository. */
export class GitManagedWriteRefusedError extends ActionRefusal {
	/** Builds the refusal for the project whose design lives in `design`. */
	constructor(readonly design: GitManagedDesign) {
		super("conflict", gitManagedRefusalMessage(design), undefined, GIT_MANAGED_REFUSAL_CODE);
		this.name = "GitManagedWriteRefusedError";
	}
}

/** The 409 body a CLI route answers a git-managed refusal with: the sentence and the code. */
export function gitManagedRefusalBody(err: GitManagedWriteRefusedError): { error: string; code: string } {
	return { error: err.message, code: GIT_MANAGED_REFUSAL_CODE };
}
