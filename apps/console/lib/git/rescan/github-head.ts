// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one GitHub read a re-scan makes itself (GIT-G12): the commit a source branch points at NOW, so a
// re-scan that ended behind the branch can queue one more for the head (rescan.ts). Pushes that arrive
// while a re-scan of the same source is outstanding are not queued — this is how the last of them is
// still scanned.
//
// The token is the loop's `scan` mode: `contents: read` and `metadata: read` on one repository, minted
// for this one call and dropped. Nothing is written.

import { z } from "zod";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import type { GitProviderResult, GitRepoRef } from "@/lib/git/provider/git-provider";
import { gitFailure, gitOk } from "@/lib/git/provider/git-provider";
import { log } from "@/lib/observability/log";
import { COMMIT_SHA } from "./keys";

const refSchema = z.object({ object: z.object({ sha: z.string() }) });

/** A branch name URL-encoded segment by segment, or null when a segment is empty, `.` or `..`. */
function encodeBranch(branch: string): string | null {
	const segments = branch.split("/");
	if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
	return segments.map((s) => encodeURIComponent(s)).join("/");
}

/** Reads the commit branch `branch` of `repo` points at, with `token` (a `scan` loop token). */
export async function readBranchHead(
	apiBaseUrl: string,
	token: string,
	repo: GitRepoRef,
	branch: string,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<string>> {
	const encoded = encodeBranch(branch);
	if (encoded === null) return gitFailure("not_found", "the branch name is not a plain ref");
	const res = await githubRequest({
		method: "GET",
		url: `${apiBaseUrl}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/git/ref/heads/${encoded}`,
		token,
		schema: refSchema,
		fetchImpl,
	});
	if (!res.ok) return res;
	if (!COMMIT_SHA.test(res.value.object.sha)) return gitFailure("unavailable", "the branch head is not a full commit id");
	return gitOk(res.value.object.sha);
}

/** The head of `branch` of `repo` with a freshly minted `scan` token, or null (logged) when it cannot be read. */
export async function branchHeadFor(
	app: GitHubAppCredentials,
	repo: GitRepoRef,
	branch: string,
	fetchImpl?: FetchLike,
): Promise<string | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "scan" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[rescan] minting a scan token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	const head = await readBranchHead(app.apiBaseUrl, minted.value.token, repo, branch, fetchImpl);
	if (!head.ok) {
		log.warn("[rescan] reading the source branch head failed", { reason: head.reason, repository: repo.repositoryId });
		return null;
	}
	return head.value;
}
