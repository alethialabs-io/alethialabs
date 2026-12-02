// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// REBASING a change branch onto the moved design branch (spec git-app-pr-loop.md §4.3, GIT-G9b).
//
// A change branch is cut from the design branch at the commit its file was rendered from. When the
// design branch moves and the change still applies, the file is rendered again from the new synced
// design — but committing that render onto the OLD branch would leave the pull request comparing
// against a merge base that no longer holds the design, and merging it would collide with the move on
// the same file. So the branch is first moved to the design branch's head (a forced ref update of a
// branch only the App writes, `alethia/change-*`), and the new render is committed on top. The pull
// request — keyed by its head branch — is the same one, updated.
//
// The token is the change path's `propose` token for that one repository; nothing here mints one.

import { z } from "zod";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import { githubProposeHost, type ProposalHost } from "@/lib/git/pr-loop/github-host";
import { type GitProviderResult, gitFailure, gitOk, type GitRepoRef } from "@/lib/git/provider/git-provider";

/** What a rebase needs: the change branch, and the design branch it is moved onto. */
export interface ResetBranchInput {
	repo: GitRepoRef;
	/** The change branch to move. Must be one of the App's own `alethia/change-` branches. */
	branch: string;
	/** The design branch whose head it is moved to. */
	toBranch: string;
}

/** The proposal host, plus moving a change branch onto the design branch's head. */
export interface ChangeHost extends ProposalHost {
	resetBranch(input: ResetBranchInput): Promise<GitProviderResult<{ sha: string }>>;
}

/**
 * The prefixes of every branch the change path writes — the person's change branches and the re-scan
 * branch (GIT-G12, `rescanBranch` in lib/git/change-pr/keys.ts); nothing else is ever force-moved.
 */
const MOVABLE_BRANCH_PREFIXES = ["alethia/change-", "alethia/rescan-"] as const;

const refSchema = z.object({ object: z.object({ sha: z.string().min(1) }) });

/** A branch name URL-encoded segment by segment, or null when a segment is empty, `.` or `..`. */
function encodeBranch(branch: string): string | null {
	const segments = branch.split("/");
	if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
	return segments.map((s) => encodeURIComponent(s)).join("/");
}

/**
 * The change host for one repository: the proposal host's reads and pull-request upsert, plus
 * `resetBranch`, all with `token` (a `propose` loop token).
 */
export function githubChangeHost(apiBaseUrl: string, token: string, fetchImpl?: FetchLike): ChangeHost {
	const propose = githubProposeHost(apiBaseUrl, token, fetchImpl);
	return {
		readFile: propose.readFile,
		openChangeRequest: propose.openChangeRequest,
		async resetBranch(input: ResetBranchInput): Promise<GitProviderResult<{ sha: string }>> {
			if (!MOVABLE_BRANCH_PREFIXES.some((p) => input.branch.startsWith(p))) {
				return gitFailure("not_found", "only a change branch is ever moved");
			}
			const branch = encodeBranch(input.branch);
			const to = encodeBranch(input.toBranch);
			if (branch === null || to === null) return gitFailure("not_found", "a branch name is not a plain ref");
			const prefix = `${apiBaseUrl}/repos/${encodeURIComponent(input.repo.owner)}/${encodeURIComponent(input.repo.name)}`;
			const head = await githubRequest({ method: "GET", url: `${prefix}/git/ref/heads/${to}`, token, schema: refSchema, fetchImpl });
			if (!head.ok) return head;
			const moved = await githubRequest({
				method: "PATCH",
				url: `${prefix}/git/refs/heads/${branch}`,
				token,
				body: { sha: head.value.object.sha, force: true },
				schema: refSchema,
				fetchImpl,
			});
			if (!moved.ok) return moved;
			return gitOk({ sha: moved.value.object.sha });
		},
	};
}
