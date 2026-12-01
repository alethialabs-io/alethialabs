// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE WRITER of a git-managed project's components (spec git-app-pr-loop.md §4.3, decision M18):
// the sync of a merged `alethia.yaml`, committed once per merge commit.
//
// The writes are the ones `alethia apply` makes for the merged file, chosen from the DESIGN_FILE plan
// of that file by the same rule the pull request's candidate used (lib/git/pr-loop/candidate.ts) and
// made through the same component write path (`applyCandidateWrites`), told it is the `sync` writer.
// The only difference from the candidate is that this transaction COMMITS. So a merge whose design did
// not move since its plan stores exactly the design that was planned, and the reviewed plan's
// `configuration_hash` matches the deploy's (lib/approvals/plan-binding.ts).
//
// ONE TRANSACTION, ALL OR NOTHING, as the loop's actor: the project row is locked, every
// environment's writes are made, and `last_synced_sha` moves to the merge commit — or nothing is
// stored and the sync check says why. `last_synced_sha` is also what makes the sync idempotent: a
// project already synced to this merge commit is left as it is, and one synced to a LATER merge is
// never written back to an older one.
//
// Nothing here removes a component or an environment: the candidate rule never produces a removal
// (decision D5), and no destroy is reachable from a merge.

import { and, eq, gt } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { type Tx, withActorScope } from "@/lib/db";
import { gitPullRequests, projects } from "@/lib/db/schema";
import type { CandidateComponentWrite } from "@/lib/git/pr-loop/candidate";
import { applyCandidateWrites } from "@/lib/git/pr-loop/candidate-writes";
import { assertComponentWritable } from "@/lib/management-mode/gate";

/** One environment's writes in a sync. */
export interface SyncEnvironmentWrites {
	environmentId: string;
	writes: readonly CandidateComponentWrite[];
}

/** What a sync commit is asked to do. */
export interface SyncCommitInput {
	projectId: string;
	/** The design repository's row, through which a later merge is recognised. */
	repoRowId: string;
	mergeSha: string;
	mergedAt: Date;
	environments: readonly SyncEnvironmentWrites[];
}

/**
 * How the commit ended: `written` (the components and `last_synced_sha` are stored), `already_synced`
 * (a redelivery: this merge commit was synced before; nothing was written), or `superseded` (the
 * project is synced to a later merge; nothing was written).
 */
export type SyncCommitOutcome = "written" | "already_synced" | "superseded";

/** True when merge commit `syncedSha` came from a pull request of `repoRowId` merged after `mergedAt`. */
async function syncedToLaterMerge(tx: Tx, repoRowId: string, syncedSha: string, mergedAt: Date): Promise<boolean> {
	const [later] = await tx
		.select({ id: gitPullRequests.id })
		.from(gitPullRequests)
		.where(
			and(
				eq(gitPullRequests.repo_id, repoRowId),
				eq(gitPullRequests.merge_commit_sha, syncedSha),
				gt(gitPullRequests.merged_at, mergedAt),
			),
		)
		.limit(1);
	return Boolean(later);
}

/**
 * Commits the sync of one merge commit as `actor`: the component writes of every environment and
 * `last_synced_sha`, in one transaction through the management-mode gate as the `sync` writer. A
 * refusal of any write (`CandidateWriteRefusedError`, a database refusal) abandons all of it.
 */
export async function commitSync(actor: Actor, input: SyncCommitInput): Promise<SyncCommitOutcome> {
	return withActorScope(actor, async (tx): Promise<SyncCommitOutcome> => {
		const [project] = await tx
			.select({ lastSyncedSha: projects.last_synced_sha })
			.from(projects)
			.where(eq(projects.id, input.projectId))
			.limit(1)
			.for("update");
		if (!project) throw new Error("the synced project is not visible to the loop's actor");
		if (project.lastSyncedSha === input.mergeSha) return "already_synced";
		if (project.lastSyncedSha !== null && (await syncedToLaterMerge(tx, input.repoRowId, project.lastSyncedSha, input.mergedAt))) {
			return "superseded";
		}
		// THE GATE, as the sync: the one writer a git-managed project admits besides a rolled-back
		// candidate. Every write below asks it again.
		await assertComponentWritable(tx, input.projectId, "sync");
		for (const env of input.environments) {
			await applyCandidateWrites(tx, actor, input.projectId, env.environmentId, env.writes, "sync");
		}
		await tx
			.update(projects)
			.set({ last_synced_sha: input.mergeSha, updated_at: new Date() })
			.where(eq(projects.id, input.projectId));
		return "written";
	});
}
