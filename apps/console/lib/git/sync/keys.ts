// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The keys that make the sync after a merge happen once per merge commit (spec git-app-pr-loop.md
// §4.4, GIT-G6).
//
//   - `git-sync:<pull request row id>:<merge commit sha>` — the DESIGN_FILE job that plans the merged
//     `alethia.yaml` against the stored design. `uq_jobs_idempotency_key` admits one per merge commit,
//     so a redelivered `pull_request.closed` queues nothing new. Its prefix differs from the PR loop's
//     `git-pr-design:` (lib/git/pr-loop/job-keys.ts), so neither loop ever reads the other's job.
//     A RETRY of a failed sync (retry.ts, #8485) is attempt N of the same merge commit, keyed
//     `git-sync:<pull request row id>:<merge commit sha>:<N>` with N ≥ 1: still one job per attempt, so
//     two retries of one failed attempt queue one job between them. The first attempt keeps the
//     three-part key, so every job queued before retries existed still parses as attempt 0.
//   - `git-sync:<merge commit sha>:<environment id>` — the APPROVAL KEY handed to `planProject` and
//     `provisionProject` for one environment after one merge. Those hash it (`approvalKeyScope`,
//     app/server/actions/projects.ts: SHA-256 over `<operation>\n<key>`), so the PLAN and the DEPLOY a
//     merge leads to are each queued at most once. {@link syncPlanStoredKey} computes the same hash, so
//     the end of that PLAN can be recognised without a table recording it.

import { createHash } from "node:crypto";

/** The prefix of every sync key. */
const SYNC_PREFIX = "git-sync";

/** A row id: a lowercase UUID, as Postgres returns them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A full commit id, as the git tables store them. */
const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** A retry's attempt number as it appears in a key: a positive decimal without a leading zero. */
const ATTEMPT = /^[1-9][0-9]{0,5}$/;

/**
 * The key of the DESIGN_FILE job that syncs pull request `pullRequestId`'s merge commit `mergeSha`:
 * attempt 0 (the sync the merge started) or, for a retry, attempt `attempt`.
 */
export function syncJobKey(pullRequestId: string, mergeSha: string, attempt = 0): string {
	const stem = syncJobKeyStem(pullRequestId, mergeSha);
	return attempt > 0 ? `${stem}:${attempt}` : stem;
}

/** The part every attempt's key of one merge commit shares: attempt 0's key itself. */
export function syncJobKeyStem(pullRequestId: string, mergeSha: string): string {
	return `${SYNC_PREFIX}:${pullRequestId}:${mergeSha}`;
}

/** The pull request, merge commit and attempt a sync job key names, or null when `key` is not one. */
export function parseSyncJobKey(
	key: string | null | undefined,
): { pullRequestId: string; mergeSha: string; attempt: number } | null {
	if (!key) return null;
	const parts = key.split(":");
	if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== SYNC_PREFIX) return null;
	const [, pullRequestId, mergeSha, attemptPart] = parts;
	if (!UUID.test(pullRequestId) || !COMMIT_SHA.test(mergeSha)) return null;
	if (attemptPart !== undefined && !ATTEMPT.test(attemptPart)) return null;
	return { pullRequestId, mergeSha, attempt: attemptPart === undefined ? 0 : Number(attemptPart) };
}

/** The approval key of the PLAN and the DEPLOY that merge commit `mergeSha` leads to in `environmentId`. */
export function syncApprovalKey(mergeSha: string, environmentId: string): string {
	return `${SYNC_PREFIX}:${mergeSha}:${environmentId}`;
}

/**
 * What `jobs.idempotency_key` holds for the PLAN `planProject` queued under
 * {@link syncApprovalKey}`(mergeSha, environmentId)`: the same hash `approvalKeyScope` stores.
 */
export function syncPlanStoredKey(mergeSha: string, environmentId: string): string {
	return syncStoredKey("plan", mergeSha, environmentId);
}

/**
 * What `jobs.idempotency_key` holds for the DEPLOY `provisionProject` queued under
 * {@link syncApprovalKey}`(mergeSha, environmentId)` — the merge-as-approval deploy and the deploy of
 * an approved fallback request share it, so an environment gets at most one DEPLOY per merge commit.
 */
export function syncDeployStoredKey(mergeSha: string, environmentId: string): string {
	return syncStoredKey("deploy", mergeSha, environmentId);
}

/** `approvalKeyScope`'s hash of {@link syncApprovalKey} for `operation`. */
function syncStoredKey(operation: "plan" | "deploy", mergeSha: string, environmentId: string): string {
	return createHash("sha256").update(`${operation}\n${syncApprovalKey(mergeSha, environmentId)}`).digest("hex");
}
