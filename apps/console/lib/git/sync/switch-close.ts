// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Closing the pull request of a cancelled ui → git switch (#8485, founder ruling 2026-12-02: a switch
// waiting for its first sync can be cancelled, and the cancel closes its pull request).
//
// The token is the loop's `comment` token (pull requests write, metadata read) for the one repository:
// closing a pull request needs nothing more, and nothing here writes contents. The pull request is
// READ FIRST and closed only when GitHub says it is open and its head is this project's proposal
// branch — the console's row does not record the head branch, so it alone cannot prove the pull
// request is this switch's and not another project's.

import { z } from "zod";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { log } from "@/lib/observability/log";

const pullSchema = z.object({ state: z.string(), head: z.object({ ref: z.string() }) });

/**
 * `closed` (this call closed it), `not_open` (GitHub says it is already closed or merged), `not_ours`
 * (its head is not the expected branch; left alone), or `failed` (no token, or GitHub refused).
 */
export type SwitchCloseOutcome = "closed" | "not_open" | "not_ours" | "failed";

/** `owner/name` → the API path prefix of the repository, each part URL-encoded. */
function repoPath(repo: GitRepoRef): string {
	return `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/**
 * Closes pull request `number` of `repo` when it is open with head branch `headRef`, with a `comment`
 * token for that one repository. Never throws for a GitHub refusal.
 */
export async function closeSwitchPullRequest(
	app: GitHubAppCredentials,
	input: { repo: GitRepoRef; number: number; headRef: string },
	fetchImpl?: FetchLike,
): Promise<SwitchCloseOutcome> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: input.repo.installationId, repositoryId: input.repo.repositoryId, access: "comment" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[git-switch] minting a token to close the switch pull request failed", { reason: minted.reason });
		return "failed";
	}
	const url = `${app.apiBaseUrl}/${repoPath(input.repo)}/pulls/${input.number}`;
	const token = minted.value.token;
	const current = await githubRequest({ method: "GET", url, token, schema: pullSchema, fetchImpl });
	if (!current.ok) {
		log.warn("[git-switch] reading the switch pull request failed", { reason: current.reason });
		return "failed";
	}
	if (current.value.state !== "open") return "not_open";
	if (current.value.head.ref !== input.headRef) return "not_ours";
	const closed = await githubRequest({ method: "PATCH", url, token, body: { state: "closed" }, schema: pullSchema, fetchImpl });
	if (!closed.ok) {
		log.warn("[git-switch] closing the switch pull request failed", { reason: closed.reason });
		return "failed";
	}
	return "closed";
}
