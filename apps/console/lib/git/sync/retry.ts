// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RETRY A FAILED SYNC (#8485; spec git-app-pr-loop.md §4.3, drift "file vs database, only after a
// failed sync — banner with the SHA and Retry").
//
//   retrySync(actor, projectId)   — the caller has authorized `edit` on the project
//     → the last merge the sync was asked to take: for a git-managed project the newest pull request
//       merged into its design branch; for a project switching to git, the switch's merged pull request
//     → nothing failed (that merge is synced, or nothing merged)        → refused `nothing_failed`
//     → its newest attempt is still running                            → that job, `created: false`
//     → otherwise attempt N+1 of the SAME merge commit, through the same entry point the merge used
//       (`startMergeSync` / `startSwitchSync`) and the same key, suffixed with the attempt (keys.ts)
//
// IDEMPOTENT PER MERGE COMMIT: N is the number of attempts already queued, so two retries of one
// failed attempt compute the same key and the job table admits one job between them; a retry while an
// attempt runs answers with that attempt. Everything after the job — the one writer, the approval
// keys, `last_synced_sha` — is the sync's own and is idempotent per merge commit already.
//
// The retried sync runs as the loop's actor, like every sync: the person who asked for the retry is
// its trigger, not its author, and needs only `edit`, which the sync's writes need of the loop anyway.

import { ActionRefusal } from "@/lib/actions/result";
import type { Job } from "@/lib/db/schema";
import { latestMergedPullRequest, latestProposalRender, latestSwitchPullRequest, readDesignSource, syncAttempts } from "./last-merge";
import { defaultSwitchSyncDeps, startSwitchSync } from "./switch";
import { defaultMergeSyncDeps, startMergeSync, type SyncQueueOutcome } from "./sync";

/**
 * Why a retry queued nothing.
 *
 *   - `not_found`      — no such project in the caller's org.
 *   - `nothing_failed` — the project's last merge is synced, nothing has merged, or the project is
 *                        neither git-managed nor waiting on a switch's first sync.
 *   - `not_live`       — the merge can no longer be synced: its installation or repository is gone,
 *                        or the switch was cancelled.
 *   - `no_actor`       — the person who installed the App can no longer act on this project.
 *   - `no_host`        — no GitHub token could be minted for the repository.
 *   - `file_removed`   — the merge removed the design file, so there is nothing to sync.
 */
export type RetryRefusal = "not_found" | "nothing_failed" | "not_live" | "no_actor" | "no_host" | "file_removed";

/** The sentence each {@link RetryRefusal} is shown with, verbatim. */
export const RETRY_REFUSAL_TEXT: Record<RetryRefusal, string> = {
	not_found: "Project not found.",
	nothing_failed: "Nothing to retry: the project's last merge is synced, or no merge is waiting on a sync.",
	not_live: "That merge can no longer be synced: its repository or the Alethia app installation is gone, or the switch was cancelled.",
	no_actor: "The person who installed the Alethia app can no longer act on this project, so its sync cannot run.",
	no_host: "GitHub could not be reached for this repository. Try again in a moment.",
	file_removed: "The merge removed the design file, so there is nothing to sync.",
};

/**
 * A refused retry as the action contract's refusal: `not-found` for a missing project, `conflict`
 * otherwise, with the reason as its `code`, so the console and the CLI route branch on one value.
 */
export function retryRefusalError(reason: RetryRefusal): ActionRefusal {
	return new ActionRefusal(reason === "not_found" ? "not-found" : "conflict", RETRY_REFUSAL_TEXT[reason], undefined, reason);
}

/** What a retry came to: the sync job of the retried merge, or the reason none was queued. */
export type RetryOutcome =
	| { ok: true; jobId: string; created: boolean; mergeSha: string; pullRequestNumber: number; attempt: number }
	| { ok: false; reason: RetryRefusal };

/** The collaborators of a retry, replaceable in tests. */
export interface RetryDeps {
	readDesignSource: typeof readDesignSource;
	latestMergedPullRequest: typeof latestMergedPullRequest;
	latestProposalRender: typeof latestProposalRender;
	latestSwitchPullRequest: typeof latestSwitchPullRequest;
	syncAttempts: typeof syncAttempts;
	/** Attempt `attempt` of a git-managed project's sync of a merge (sync.ts `startMergeSync`). */
	startMergeSync: (pullRequestId: string, attempt: number) => Promise<SyncQueueOutcome>;
	/** Attempt `attempt` of a switch's first sync (switch.ts `startSwitchSync`). */
	startSwitchSync: (pullRequestId: string, projectId: string, attempt: number) => Promise<SyncQueueOutcome>;
}

/** The production collaborators. */
export const defaultRetryDeps: RetryDeps = {
	readDesignSource,
	latestMergedPullRequest,
	latestProposalRender,
	latestSwitchPullRequest,
	syncAttempts,
	startMergeSync: (pullRequestId, attempt) => startMergeSync(pullRequestId, defaultMergeSyncDeps, attempt),
	startSwitchSync: (pullRequestId, projectId, attempt) => startSwitchSync(pullRequestId, projectId, defaultSwitchSyncDeps, attempt),
};

/** A job that has not ended. */
const RUNNING: ReadonlySet<Job["status"]> = new Set(["QUEUED", "CLAIMED", "PROCESSING"]);

/**
 * Re-runs the last failed sync of project `projectId` in org `orgId`. The caller has authorized
 * `edit` on the project. See the file comment for what counts as failed and why it is idempotent.
 */
export async function retrySync(orgId: string, projectId: string, deps: RetryDeps = defaultRetryDeps): Promise<RetryOutcome> {
	const source = await deps.readDesignSource(projectId, orgId);
	if (!source) return { ok: false, reason: "not_found" };
	if (!source.repoRowId || !source.branch) return { ok: false, reason: "nothing_failed" };

	let merge: { id: string; number: number; mergeSha: string | null } | null;
	if (source.mode === "git") {
		merge = await deps.latestMergedPullRequest(source.repoRowId, source.branch);
	} else {
		const render = await deps.latestProposalRender(projectId);
		const pr = render ? await deps.latestSwitchPullRequest(source.repoRowId, source.branch, render.createdAt) : null;
		merge = pr && pr.state === "merged" ? pr : null;
	}
	if (!merge || merge.mergeSha === null) return { ok: false, reason: "nothing_failed" };
	// A git-managed project synced to this merge commit has nothing to retry; a switching project never
	// is (the successful first sync flips it to git).
	if (source.mode === "git" && source.lastSyncedSha === merge.mergeSha) return { ok: false, reason: "nothing_failed" };

	const attempts = await deps.syncAttempts(projectId, merge.id, merge.mergeSha);
	const base = { mergeSha: merge.mergeSha, pullRequestNumber: merge.number };
	if (attempts.latest && RUNNING.has(attempts.latest.status)) {
		return { ok: true, jobId: attempts.latest.id, created: false, attempt: Math.max(attempts.count - 1, 0), ...base };
	}
	const attempt = attempts.count;
	const queued =
		source.mode === "git"
			? await deps.startMergeSync(merge.id, attempt)
			: await deps.startSwitchSync(merge.id, projectId, attempt);
	if (queued.kind === "queued") return { ok: true, jobId: queued.jobId, created: queued.created, attempt, ...base };
	return { ok: false, reason: queued.reason === "already_synced" ? "nothing_failed" : queued.reason };
}
