"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's entry point to a CHANGE pull request (spec git-app-pr-loop.md §4.3, decision M18,
// GIT-G9): in a git-managed project, the staged canvas, agent and CLI edits become a pull request
// against `alethia.yaml`. PDP-gated on the project; the work is lib/git/change-pr/**.

import { z } from "zod";
import { authorize } from "@/lib/authz/guard";
import {
	type ChangePullRequestState,
	type ChangeStart,
	readChangePullRequestState,
	startChangePullRequest,
} from "@/lib/git/change-pr/change-pr";

/**
 * Opens, or brings up to date, the change pull request of a git-managed project from everything
 * staged in it. The file is rendered from the stored design plus the staged rows; when the render
 * ends, the App commits it to `alethia/change-<project>-<synced commit>` and opens the pull request
 * into the design branch, or updates the one already open. No component is written: the merge's sync
 * is what records the change.
 */
export async function openChangePullRequest(projectId: string): Promise<ChangeStart> {
	const id = z.string().uuid().parse(projectId);
	const actor = await authorize("edit", { type: "project", id });
	return startChangePullRequest(actor, id);
}

/** Where the project's latest change pull request stands: none, rendering, opened, or refused. */
export async function getChangePullRequestState(projectId: string): Promise<ChangePullRequestState> {
	const id = z.string().uuid().parse(projectId);
	const actor = await authorize("view", { type: "project", id });
	return readChangePullRequestState(actor, id);
}
