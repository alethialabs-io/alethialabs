// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `upsertComment` on GitHub (lib/git/provider/git-provider.ts; spec git-app-pr-loop.md §4.4, GIT-G11):
// the ONE comment a pull request carries for a key, created once and edited in place after that.
//
// The comment is found again in two ways. The id a previous call returned (kept on the pull request's
// row) is tried first; when it is gone (deleted by a person) the pull request's comments are searched
// for a hidden marker built from the key. A marker alone is not proof of authorship — anyone can type
// it into a comment — so a match must ALSO be written by this App's bot account; a person's comment
// that quotes the marker is never edited.
//
// Every call goes through `githubRequest`, with a token minted for ONE repository and `pull_requests:
// write` only, so this path cannot read or write the repository's contents.

import { z } from "zod";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import {
	type CommentRef,
	type GitProviderAdapter,
	type GitProviderResult,
	type GitRepoRef,
	gitFailure,
	gitOk,
	type UpsertCommentInput,
} from "@/lib/git/provider/git-provider";

/** The part of the provider contract the comment path uses. */
export type PlanCommentHost = Pick<GitProviderAdapter, "upsertComment">;

/** GitHub's cap on a comment body (https://docs.github.com/en/rest/issues/comments). */
const COMMENT_BODY_MAX = 65_536;

/** Comments read per page while searching, and the most pages read. */
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/**
 * The comment keys this host keeps, a closed set: the key is written into an HTML comment, so it is
 * never taken from anywhere but this list.
 */
const COMMENT_KEYS: ReadonlySet<string> = new Set(["plan-summary"]);

/** A GitHub comment id. */
const COMMENT_ID_PATTERN = /^[1-9][0-9]{0,18}$/;

const commentSchema = z.object({ id: z.number().int().positive() });
const listedCommentSchema = z.object({
	id: z.number().int().positive(),
	body: z.string().nullish(),
	user: z.object({ login: z.string(), type: z.string() }).nullish(),
});
const commentListSchema = z.array(listedCommentSchema);

/** The hidden line that names a comment's purpose; it renders as nothing on GitHub. */
export function commentMarker(key: string): string {
	return `<!-- alethia:${key} -->`;
}

/** `owner/name` → the API path prefix of the repository, each part URL-encoded. */
function repoPath(repo: GitRepoRef): string {
	return `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/** The marker, then `body`, cut so the whole stays under GitHub's cap. */
function fullBody(key: string, body: string): string {
	const marker = commentMarker(key);
	const room = COMMENT_BODY_MAX - marker.length - 1;
	const cut = body.length <= room ? body : `${body.slice(0, room - 1)}…`;
	return `${marker}\n${cut}`;
}

/**
 * The comment host on GitHub: `token` is a `comment` loop token for the repository the calls name,
 * `apiBaseUrl` the App's REST base and `appSlug` the App's slug — its bot account is `<slug>[bot]`.
 */
export function githubCommentHost(
	apiBaseUrl: string,
	token: string,
	appSlug: string,
	fetchImpl?: FetchLike,
): PlanCommentHost {
	const botLogin = `${appSlug}[bot]`;

	/** The id of this App's earlier comment carrying `marker` on pull request `number`, or null. */
	async function findOwn(repo: GitRepoRef, number: number, marker: string): Promise<GitProviderResult<string | null>> {
		for (let page = 1; page <= MAX_PAGES; page++) {
			const res = await githubRequest({
				method: "GET",
				url: `${apiBaseUrl}/${repoPath(repo)}/issues/${number}/comments?per_page=${PAGE_SIZE}&page=${page}`,
				token,
				schema: commentListSchema,
				fetchImpl,
			});
			if (!res.ok) return res;
			const own = res.value.find(
				(c) => c.user?.type === "Bot" && c.user.login === botLogin && (c.body ?? "").startsWith(marker),
			);
			if (own) return gitOk(String(own.id));
			if (res.value.length < PAGE_SIZE) return gitOk(null);
		}
		return gitOk(null);
	}

	/** Edits comment `commentId` to `body`. */
	async function edit(repo: GitRepoRef, commentId: string, body: string): Promise<GitProviderResult<CommentRef>> {
		const res = await githubRequest({
			method: "PATCH",
			url: `${apiBaseUrl}/${repoPath(repo)}/issues/comments/${commentId}`,
			token,
			body: { body },
			schema: commentSchema,
			fetchImpl,
		});
		return res.ok ? gitOk({ commentId: String(res.value.id), created: false }) : res;
	}

	return {
		async upsertComment(input: UpsertCommentInput): Promise<GitProviderResult<CommentRef>> {
			if (!COMMENT_KEYS.has(input.key)) return gitFailure("unsupported", "the comment key is not one this host keeps");
			if (!Number.isInteger(input.changeRequestNumber) || input.changeRequestNumber <= 0) {
				return gitFailure("not_found", "the pull request number is not a GitHub number");
			}
			const marker = commentMarker(input.key);
			const body = fullBody(input.key, input.body);

			if (input.commentId !== undefined && COMMENT_ID_PATTERN.test(input.commentId)) {
				const edited = await edit(input.repo, input.commentId, body);
				// A comment a person deleted is searched for again (and then created); any other refusal
				// is the answer, because creating a second comment beside one we cannot edit is the spam
				// this function exists to prevent.
				if (edited.ok || edited.reason !== "not_found") return edited;
			}

			const found = await findOwn(input.repo, input.changeRequestNumber, marker);
			if (!found.ok) return found;
			if (found.value !== null) return edit(input.repo, found.value, body);

			const created = await githubRequest({
				method: "POST",
				url: `${apiBaseUrl}/${repoPath(input.repo)}/issues/${input.changeRequestNumber}/comments`,
				token,
				body: { body },
				schema: commentSchema,
				fetchImpl,
			});
			return created.ok ? gitOk({ commentId: String(created.value.id), created: true }) : created;
		},
	};
}
