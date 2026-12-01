// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub calls the pull-request loop makes (spec git-app-pr-loop.md §4.4, GIT-G5), behind the
// host-neutral contract in lib/git/provider/git-provider.ts: `readFile` and `setCheck`.
//
// One host value is built per webhook delivery or per job end, holding a token minted for THAT
// repository alone (`mintPullRequestLoopToken`). Every call goes through `githubRequest`, which maps a
// refusal onto the contract's closed set and never forwards GitHub's response body.
//
// The repository is addressed by `owner/name` as our row holds it; each path segment is
// URL-encoded, so a design path cannot leave the `contents/` prefix.

import { z } from "zod";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import {
	type ChangeRequestRef,
	type CheckRef,
	type GitFile,
	type GitProviderAdapter,
	type GitProviderResult,
	type GitRepoRef,
	gitFailure,
	gitOk,
	type OpenChangeRequestInput,
	type ReadFileInput,
	type SetCheckInput,
} from "@/lib/git/provider/git-provider";

/** The part of the provider contract the loop's check path uses. */
export type PullRequestLoopHost = Pick<GitProviderAdapter, "readFile" | "setCheck">;

/** The part of the provider contract the proposal path uses. */
export type ProposalHost = Pick<GitProviderAdapter, "readFile" | "openChangeRequest">;

/** GitHub's caps on a check run's output (https://docs.github.com/en/rest/checks/runs). */
const CHECK_TITLE_MAX = 255;
const CHECK_SUMMARY_MAX = 65_535;

/** The largest design or values file the loop reads, in bytes. A bigger one is refused, not cut. */
const MAX_DESIGN_FILE_BYTES = 1_000_000;

const contentsSchema = z.object({
	type: z.string(),
	sha: z.string().min(1),
	size: z.number().int().nonnegative(),
	encoding: z.string().optional(),
	content: z.string().optional(),
});

const checkRunSchema = z.object({ id: z.number().int().positive() });

/** `owner/name` → the API path prefix of the repository, each part URL-encoded. */
function repoPath(repo: GitRepoRef): string {
	return `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/**
 * A repository-relative path, URL-encoded segment by segment, or null when a segment is empty, `.` or
 * `..`: those would let URL normalization move the request off the `contents/` endpoint.
 */
function encodePath(path: string): string | null {
	const segments = path.split("/");
	if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
	return segments.map((s) => encodeURIComponent(s)).join("/");
}

/** `text` cut to `max` characters, marked when cut. */
function cap(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * The loop's GitHub host: `token` is a loop token for the repository the calls name, `apiBaseUrl` the
 * App's REST base.
 */
export function githubLoopHost(apiBaseUrl: string, token: string, fetchImpl?: FetchLike): PullRequestLoopHost {
	return {
		async readFile(input: ReadFileInput): Promise<GitProviderResult<GitFile | null>> {
			const path = encodePath(input.path);
			if (path === null) return gitFailure("not_found", "the path is not a plain repository path");
			const url = `${apiBaseUrl}/${repoPath(input.repo)}/contents/${path}?ref=${encodeURIComponent(input.ref)}`;
			const res = await githubRequest({ method: "GET", url, token, schema: contentsSchema, fetchImpl });
			if (!res.ok) return res.reason === "not_found" ? gitOk(null) : res;
			const file = res.value;
			if (file.type !== "file") return gitOk(null);
			if (file.size > MAX_DESIGN_FILE_BYTES) {
				return gitFailure("unsupported", `${input.path} is larger than ${MAX_DESIGN_FILE_BYTES} bytes`);
			}
			if (file.encoding !== "base64" || file.content === undefined) {
				return gitFailure("unsupported", `${input.path} was not returned inline`);
			}
			const content = Buffer.from(file.content.replace(/\n/g, ""), "base64").toString("utf8");
			return gitOk({ path: input.path, ref: input.ref, blobSha: file.sha, content });
		},

		async setCheck(input: SetCheckInput): Promise<GitProviderResult<CheckRef>> {
			const body: Record<string, unknown> = {
				name: input.name,
				status: input.state.status,
				output: { title: cap(input.title, CHECK_TITLE_MAX), summary: cap(input.summary, CHECK_SUMMARY_MAX) },
			};
			if (input.state.status === "completed") {
				body.conclusion = input.state.conclusion;
				body.completed_at = new Date().toISOString();
			}
			if (input.detailsUrl) body.details_url = input.detailsUrl;
			if (input.externalId) body.external_id = input.externalId;
			if (input.checkId === undefined) {
				body.head_sha = input.headSha;
				const res = await githubRequest({
					method: "POST",
					url: `${apiBaseUrl}/${repoPath(input.repo)}/check-runs`,
					token,
					body,
					schema: checkRunSchema,
					fetchImpl,
				});
				return res.ok ? gitOk({ checkId: String(res.value.id) }) : res;
			}
			if (!/^[1-9][0-9]{0,18}$/.test(input.checkId)) return gitFailure("not_found", "check id is not a GitHub id");
			const res = await githubRequest({
				method: "PATCH",
				url: `${apiBaseUrl}/${repoPath(input.repo)}/check-runs/${input.checkId}`,
				token,
				body,
				schema: checkRunSchema,
				fetchImpl,
			});
			return res.ok ? gitOk({ checkId: String(res.value.id) }) : res;
		},
	};
}

const refSchema = z.object({ object: z.object({ sha: z.string().min(1) }) });
const createdRefSchema = z.object({ ref: z.string() });
const putContentsSchema = z.object({ commit: z.object({ sha: z.string().min(1) }) });
const pullSchema = z.object({ number: z.number().int().positive(), html_url: z.string() });
const pullListSchema = z.array(pullSchema);

/**
 * The proposal host: reads files and opens (or brings up to date) a pull request from a branch of the
 * SAME repository, with `token` a `propose` loop token for that repository. Follows the contract of
 * `openChangeRequest`: the head branch is created from the base when it does not exist, each file is
 * committed to it — refused with `conflict` when `expectedBlobSha` does not match what the branch
 * holds — and the open pull request from that head is updated, or one is opened.
 */
export function githubProposeHost(apiBaseUrl: string, token: string, fetchImpl?: FetchLike): ProposalHost {
	const reader = githubLoopHost(apiBaseUrl, token, fetchImpl);
	return {
		readFile: reader.readFile,
		async openChangeRequest(input: OpenChangeRequestInput): Promise<GitProviderResult<ChangeRequestRef>> {
			const base = encodePath(input.baseBranch);
			const head = encodePath(input.headBranch);
			if (base === null || head === null) return gitFailure("not_found", "a branch name is not a plain ref");
			const prefix = `${apiBaseUrl}/${repoPath(input.repo)}`;
			const baseRef = await githubRequest({ method: "GET", url: `${prefix}/git/ref/heads/${base}`, token, schema: refSchema, fetchImpl });
			if (!baseRef.ok) return baseRef;
			const created = await githubRequest({
				method: "POST",
				url: `${prefix}/git/refs`,
				token,
				body: { ref: `refs/heads/${input.headBranch}`, sha: baseRef.value.object.sha },
				schema: createdRefSchema,
				fetchImpl,
			});
			// `conflict` (422) is a branch that already exists: the call then updates it.
			if (!created.ok && created.reason !== "conflict") return created;

			let headSha = baseRef.value.object.sha;
			for (const file of input.files) {
				// The precondition is against the head branch's starting point — the base — so a proposal
				// made again onto its own earlier branch is not refused by its own earlier commit.
				if (file.expectedBlobSha !== undefined) {
					const atBase = await reader.readFile({ repo: input.repo, path: file.path, ref: input.baseBranch });
					if (!atBase.ok) return atBase;
					if ((atBase.value?.blobSha ?? null) !== file.expectedBlobSha) {
						return gitFailure("conflict", `${file.path} is not the file the change was rendered from`);
					}
				}
				const current = await reader.readFile({ repo: input.repo, path: file.path, ref: input.headBranch });
				if (!current.ok) return current;
				const path = encodePath(file.path);
				if (path === null) return gitFailure("not_found", "the path is not a plain repository path");
				const put = await githubRequest({
					method: "PUT",
					url: `${prefix}/contents/${path}`,
					token,
					body: {
						message: input.commitMessage,
						content: Buffer.from(file.content, "utf8").toString("base64"),
						branch: input.headBranch,
						...(current.value ? { sha: current.value.blobSha } : {}),
					},
					schema: putContentsSchema,
					fetchImpl,
				});
				if (!put.ok) return put;
				headSha = put.value.commit.sha;
			}

			const headLabel = encodeURIComponent(`${input.repo.owner}:${input.headBranch}`);
			const open = await githubRequest({
				method: "GET",
				url: `${prefix}/pulls?state=open&head=${headLabel}&base=${encodeURIComponent(input.baseBranch)}`,
				token,
				schema: pullListSchema,
				fetchImpl,
			});
			if (!open.ok) return open;
			const existing = open.value[0];
			if (existing) {
				const updated = await githubRequest({
					method: "PATCH",
					url: `${prefix}/pulls/${existing.number}`,
					token,
					body: { title: input.title, body: input.body },
					schema: pullSchema,
					fetchImpl,
				});
				if (!updated.ok) return updated;
				return gitOk({ number: existing.number, url: updated.value.html_url, headBranch: input.headBranch, headSha, created: false });
			}
			const opened = await githubRequest({
				method: "POST",
				url: `${prefix}/pulls`,
				token,
				body: { title: input.title, body: input.body, head: input.headBranch, base: input.baseBranch },
				schema: pullSchema,
				fetchImpl,
			});
			if (!opened.ok) return opened;
			return gitOk({ number: opened.value.number, url: opened.value.html_url, headBranch: input.headBranch, headSha, created: true });
		},
	};
}
