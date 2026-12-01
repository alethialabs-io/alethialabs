// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The names a CHANGE pull request is found by (spec git-app-pr-loop.md §4.3, GIT-G9): the
// idempotency key of its render job, and the branch its file is committed to.
//
// THE KEY IS THE LINK, as in lib/git/pr-loop/job-keys.ts: the render job carries
// `git-change:<project id>:<base sha>:<digest>[:<nonce>]` in `jobs.idempotency_key`, and its end finds
// the project, the synced commit the render started from, and the staged state it rendered through it.
//
//   - `<base sha>` is the project's `last_synced_sha` when the render was asked for: the commit of the
//     design branch whose file the stored design IS. The file is rendered from the stored design, so
//     this is the file it was rendered from, and the end refuses when the project has synced since.
//   - `<digest>` is the digest of the staged rows rendered (stagedDigest in overlay.ts). Asking twice
//     for the same staged state on the same base finds the same job, so a double click renders once.
//   - `<nonce>` is present only on a retry after a render that failed or a pull request that could not
//     be opened: a retry must render again, and the key of the failed attempt already holds a job.
//
// It cannot collide with the loop's own keys (`git-pr-design:`, `git-pr-plan:`, `git-proposal:`) or
// with an approval key (64 hex characters, no colon).

/** The prefix of a change-render job key. */
const CHANGE_PREFIX = "git-change";

/** A row id: a lowercase UUID, as Postgres returns them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A full commit id, as `projects.last_synced_sha` stores it (`projects_last_synced_sha_commit`). */
const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** A staged-state digest: 32 lowercase hex characters. */
const DIGEST = /^[0-9a-f]{32}$/;

/** What a change-render job key names. */
export interface ChangeJobKey {
	projectId: string;
	baseSha: string;
	digest: string;
}

/** The key of the job that renders `digest`'s staged state of `projectId` onto synced commit `baseSha`. */
export function changeJobKey(projectId: string, baseSha: string, digest: string, nonce?: number): string {
	const key = `${CHANGE_PREFIX}:${projectId}:${baseSha}:${digest}`;
	return nonce === undefined ? key : `${key}:${nonce}`;
}

/** The prefix every attempt of one (project, base, digest) shares — the first attempt's key and its retries. */
export function changeJobKeyStem(projectId: string, baseSha: string, digest: string): string {
	return changeJobKey(projectId, baseSha, digest);
}

/** The prefix of every change-render job key of `projectId`. */
export function changeJobKeyProjectPrefix(projectId: string): string {
	return `${CHANGE_PREFIX}:${projectId}:`;
}

/** What a change-render job key names, or null when `key` is not one. */
export function parseChangeJobKey(key: string | null | undefined): ChangeJobKey | null {
	if (!key) return null;
	const parts = key.split(":");
	if (parts.length !== 4 && parts.length !== 5) return null;
	const [prefix, projectId, baseSha, digest, nonce] = parts;
	if (prefix !== CHANGE_PREFIX || !UUID.test(projectId) || !COMMIT_SHA.test(baseSha) || !DIGEST.test(digest)) {
		return null;
	}
	if (nonce !== undefined && !/^[0-9]{1,16}$/.test(nonce)) return null;
	return { projectId, baseSha, digest };
}

/**
 * The branch a change of `projectId` rendered onto synced commit `baseSha` is committed to.
 *
 * Edits made between two syncs land on ONE branch, so a second edit updates the same pull request.
 * Once that pull request merges and the sync records a new `last_synced_sha`, the next edit names a
 * new branch: a branch cut from an older design is never written to again, so a commit is never
 * stacked onto a file this change was not rendered from. The `alethia/change-` prefix is what the
 * loop records the pull request as kind `change` by (lib/git/pr-loop/store.ts).
 */
export function changeBranch(projectId: string, baseSha: string): string {
	return `alethia/change-${projectId.slice(0, 8)}-${baseSha.slice(0, 12)}`;
}
