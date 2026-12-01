// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub calls the sync after a merge makes (spec git-app-pr-loop.md §4.4–4.6, GIT-G6): read the
// merged file, report on a check on the merge commit, and ask whether the design branch is protected.
//
// The token is the pull-request loop's `check` token (contents read, checks write, metadata read),
// minted for the one repository and dropped after the call — no wider permission is taken to answer
// the protection question (decision D3). GitHub's branch read (`GET /repos/{o}/{r}/branches/{b}`)
// carries a `protected` flag under those grants; any refusal is `unknown`, which the merge conditions
// treat exactly as unprotected, so the merge then produces a console approval request instead.

import { z } from "zod";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import {
	type BranchProtection,
	type GetBranchProtectionInput,
	type GitProviderAdapter,
	type GitProviderResult,
	type GitRepoRef,
	gitOk,
} from "@/lib/git/provider/git-provider";
import { log } from "@/lib/observability/log";

/** The calls the sync makes, from the provider contract. */
export type SyncHost = Pick<GitProviderAdapter, "readFile" | "setCheck" | "getBranchProtection"> & {
	/** The id of the newest check named `name` on `sha`, or null when there is none (or it cannot be read). */
	findCheck(repo: GitRepoRef, sha: string, name: string): Promise<string | null>;
};

const branchSchema = z.object({ protected: z.boolean() });

/** The answer when this connection cannot tell. */
const UNKNOWN: BranchProtection = { state: "unknown" };
const checkRunsSchema = z.object({ check_runs: z.array(z.object({ id: z.number().int().positive() })) });

/** `owner/name` → the API path prefix of the repository, each part URL-encoded. */
function repoPath(repo: GitRepoRef): string {
	return `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/** The sync host over a `check` loop token for one repository. */
export function githubSyncHost(apiBaseUrl: string, token: string, fetchImpl?: FetchLike): SyncHost {
	const loop = githubLoopHost(apiBaseUrl, token, fetchImpl);
	return {
		readFile: loop.readFile,
		setCheck: loop.setCheck,
		async getBranchProtection(input: GetBranchProtectionInput): Promise<GitProviderResult<BranchProtection>> {
			// The branch name is one path segment: GitHub's route takes a slash-separated name as is,
			// so each part is encoded and an empty, `.` or `..` part answers `unknown` unasked.
			const parts = input.branch.split("/");
			if (parts.some((p) => p === "" || p === "." || p === "..")) return gitOk(UNKNOWN);
			const branch = parts.map((p) => encodeURIComponent(p)).join("/");
			const res = await githubRequest({
				method: "GET",
				url: `${apiBaseUrl}/${repoPath(input.repo)}/branches/${branch}`,
				token,
				schema: branchSchema,
				fetchImpl,
			});
			if (!res.ok) return gitOk(UNKNOWN);
			const answer: BranchProtection = { state: res.value.protected ? "protected" : "unprotected" };
			return gitOk(answer);
		},
		async findCheck(repo, sha, name) {
			const res = await githubRequest({
				method: "GET",
				url: `${apiBaseUrl}/${repoPath(repo)}/commits/${encodeURIComponent(sha)}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest`,
				token,
				schema: checkRunsSchema,
				fetchImpl,
			});
			if (!res.ok) return null;
			const first = res.value.check_runs[0];
			return first ? String(first.id) : null;
		},
	};
}

/** A sync host minted for `repo`, or null (and logged) when the mint was refused. */
export async function syncHostFor(
	app: GitHubAppCredentials,
	repo: GitRepoRef,
	fetchImpl?: FetchLike,
): Promise<SyncHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "check" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[git-sync] minting a check token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubSyncHost(app.apiBaseUrl, minted.value.token, fetchImpl);
}
