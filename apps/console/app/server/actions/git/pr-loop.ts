"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's entry point into the pull-request loop (spec git-app-pr-loop.md §4.3, §4.4, GIT-G5):
// propose a project's design file as a pull request. PDP-gated on the project; the loop's own work runs
// from the webhook route and the job-status route (lib/git/pr-loop/**).

import { z } from "zod";
import { authorize } from "@/lib/authz/guard";
import { designTargetSchema, type ProposalRefusal, startProposal } from "@/lib/git/pr-loop/proposal";

/** What {@link openProposalPullRequest} came to. */
export type ProposalStart = { ok: true; jobId: string } | { ok: false; reason: ProposalRefusal | "invalid_target" };

/**
 * Starts the proposal pull request of a UI-managed project: records where its `alethia.yaml` is to live
 * (a repository an active installation of the project's org holds, a branch, a path) and queues the
 * render; when the render ends, the App commits the file to `alethia/proposal-<project>` and opens the
 * pull request into that branch. The project stays UI-managed — the switch is management mode's, once
 * the pull request has merged (GIT-G7).
 */
export async function openProposalPullRequest(projectId: string, target: unknown): Promise<ProposalStart> {
	const id = z.string().uuid().parse(projectId);
	const actor = await authorize("edit", { type: "project", id });
	const parsed = designTargetSchema.safeParse(target);
	if (!parsed.success) return { ok: false, reason: "invalid_target" };
	return startProposal(actor, id, parsed.data);
}
