// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FLIP of a ui → git switch (spec git-app-pr-loop.md §4.3, G7; #8485): the one statement that
// makes a project git-managed. Its only caller is the end of the switch's first sync
// (lib/git/sync/switch.ts), and only when that sync planned NO change — so the components stay
// exactly what they were, and only the project row moves.

import { and, eq } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { projects } from "@/lib/db/schema";

/** What the switch's first sync flips: the project, and the target and commit it planned. */
export interface SwitchCompletionInput {
	projectId: string;
	repoRowId: string;
	branch: string;
	path: string;
	mergeSha: string;
}

/**
 * `switched` (the project is now git-managed from the merge commit) or `target_moved` (the switch was
 * cancelled, re-targeted or already completed since the plan; nothing was written).
 */
export type SwitchCompletion = "switched" | "target_moved";

/**
 * Flips project `projectId` to git as `actor`, recording `mergeSha` as its last synced commit — only
 * while it is still UI-managed with exactly the target the merged file was planned for. A cancel that
 * cleared the target, or a new target, between the plan and now leaves the project as it is.
 */
export async function completeSwitchToGit(actor: Actor, input: SwitchCompletionInput): Promise<SwitchCompletion> {
	return withActorScope(actor, async (tx): Promise<SwitchCompletion> => {
		const flipped = await tx
			.update(projects)
			.set({ management_mode: "git", last_synced_sha: input.mergeSha, updated_at: new Date() })
			.where(
				and(
					eq(projects.id, input.projectId),
					eq(projects.org_id, actor.orgId),
					eq(projects.management_mode, "ui"),
					eq(projects.design_repo_id, input.repoRowId),
					eq(projects.design_branch, input.branch),
					eq(projects.design_path, input.path),
				),
			)
			.returning({ id: projects.id });
		return flipped.length === 1 ? "switched" : "target_moved";
	});
}
