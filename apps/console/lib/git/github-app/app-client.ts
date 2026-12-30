// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub calls made AS THE APP or AS AN INSTALLATION: read one installation, mint an installation
// token, list the repositories an installation can see. The calls made as the installing PERSON are
// in user-client.ts.
//
// THE TOKEN RULE (spec §4.5, §4.6). A token handed to a job is minted for ONE repository, by its id,
// with `contents` at the level the job needs and `metadata: read` — nothing else the App holds. The
// answer is checked, not trusted: a token GitHub reports as covering any other repository, or any
// permission beyond what was asked, is refused here rather than handed on. An installation token is
// valid for an hour and is never stored.

import { z } from "zod";
import { type GitProviderResult, gitFailure, gitOk, type RepoToken } from "@/lib/git/provider/git-provider";
import { type FetchLike, githubRequest } from "./api";
import type { GitHubAppCredentials } from "./credentials";
import { signAppJwt } from "./jwt";

/** A host identifier this code interpolates into a path: a positive decimal integer, as GitHub's are. */
const HOST_ID = /^[1-9][0-9]{0,18}$/;

/** Whether `id` is a GitHub numeric id written as text — the only shape put into an API path here. */
export function isGitHubId(id: string): boolean {
	return HOST_ID.test(id);
}

/** The most pages any listing here reads; past it the listing is refused rather than truncated. */
export const MAX_LIST_PAGES = 100;

/** Items per page for every listing (GitHub's maximum). */
export const LIST_PAGE_SIZE = 100;

const permissionLevel = z.enum(["read", "write", "admin"]);

const accountSchema = z.object({
	id: z.number().int().positive(),
	login: z.string().min(1),
	type: z.string(),
});

const installationSchema = z.object({
	id: z.number().int().positive(),
	account: accountSchema.nullable(),
	repository_selection: z.enum(["all", "selected"]),
	permissions: z.record(z.string(), permissionLevel),
	suspended_at: z.string().nullable().optional(),
});

/** One installation as `GET /app/installations/{id}` describes it. */
export interface GitHubInstallation {
	installationId: string;
	account: { id: string; login: string; type: "user" | "organization" };
	repositorySelection: "all" | "selected";
	permissions: Record<string, "read" | "write" | "admin">;
	suspended: boolean;
}

/**
 * Reads one installation as the App. `not_found` when it does not exist or belongs to another App.
 * An installation on an enterprise account (no user or organization) is `unsupported`.
 */
export async function getInstallation(
	app: GitHubAppCredentials,
	installationId: string,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<GitHubInstallation>> {
	if (!isGitHubId(installationId)) return gitFailure("not_found", "installation id is not a GitHub id");
	const res = await githubRequest({
		method: "GET",
		url: `${app.apiBaseUrl}/app/installations/${installationId}`,
		token: await signAppJwt(app),
		schema: installationSchema,
		fetchImpl,
	});
	if (!res.ok) return res;
	const { account } = res.value;
	if (account === null || (account.type !== "User" && account.type !== "Organization")) {
		return gitFailure("unsupported", "the installation is not on a user or organization account");
	}
	return gitOk({
		installationId: String(res.value.id),
		account: {
			id: String(account.id),
			login: account.login,
			type: account.type === "User" ? "user" : "organization",
		},
		repositorySelection: res.value.repository_selection,
		permissions: res.value.permissions,
		suspended: Boolean(res.value.suspended_at),
	});
}

const accessTokenSchema = z.object({
	token: z.string().min(1),
	expires_at: z.string(),
	permissions: z.record(z.string(), permissionLevel).optional(),
	repository_selection: z.enum(["all", "selected"]).optional(),
	repositories: z.array(z.object({ id: z.number().int().positive() })).optional(),
});

/**
 * What a minted token may be asked for. `repositoryId` absent means every repository the installation
 * can see, which only the install callback uses — to list them once, with `metadata: read` alone.
 */
interface AccessTokenRequest {
	installationId: string;
	repositoryId?: string;
	permissions: Record<string, "read" | "write">;
}

/** The rank of a permission level, to compare what was granted against what was asked. */
const LEVEL_RANK: Record<"read" | "write" | "admin", number> = { read: 1, write: 2, admin: 3 };

/**
 * Why a token GitHub returned is not the token that was asked for, or null when it is. Exported for
 * the test: this is the check that keeps a wider token from reaching a job.
 */
export function tokenScopeProblem(
	asked: AccessTokenRequest,
	granted: z.infer<typeof accessTokenSchema>,
): string | null {
	if (asked.repositoryId !== undefined) {
		const ids = granted.repositories?.map((r) => String(r.id)) ?? [];
		if (ids.length !== 1 || ids[0] !== asked.repositoryId) {
			return "the token is not limited to the one repository asked for";
		}
	}
	const grantedPermissions = granted.permissions ?? {};
	for (const [name, level] of Object.entries(grantedPermissions)) {
		const wanted = asked.permissions[name];
		if (wanted === undefined) return `the token carries ${name}, which was not asked for`;
		if (LEVEL_RANK[level] > LEVEL_RANK[wanted]) return `the token carries ${name}:${level}, above ${wanted}`;
	}
	return null;
}

/** Mints an installation token for exactly what `asked` names, and checks that it is exactly that. */
async function mintAccessToken(
	app: GitHubAppCredentials,
	asked: AccessTokenRequest,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<RepoToken>> {
	if (!isGitHubId(asked.installationId)) return gitFailure("not_found", "installation id is not a GitHub id");
	if (asked.repositoryId !== undefined && !isGitHubId(asked.repositoryId)) {
		return gitFailure("not_found", "repository id is not a GitHub id");
	}
	const body: Record<string, unknown> = { permissions: asked.permissions };
	if (asked.repositoryId !== undefined) body.repository_ids = [Number(asked.repositoryId)];
	const res = await githubRequest({
		method: "POST",
		url: `${app.apiBaseUrl}/app/installations/${asked.installationId}/access_tokens`,
		token: await signAppJwt(app),
		body,
		schema: accessTokenSchema,
		fetchImpl,
	});
	if (!res.ok) return res;
	const problem = tokenScopeProblem(asked, res.value);
	if (problem !== null) return gitFailure("permission_denied", problem);
	const expiresAt = new Date(res.value.expires_at);
	if (Number.isNaN(expiresAt.getTime())) return gitFailure("unavailable", "the token has no readable expiry");
	return gitOk({ token: res.value.token, expiresAt });
}

/**
 * A token for ONE repository of an installation: `contents` at the level asked, `metadata: read`,
 * nothing else. This is the only way lib/git/github-app/** mints a token a job can hold.
 */
export async function mintRepositoryToken(
	app: GitHubAppCredentials,
	input: { installationId: string; repositoryId: string; contents: "read" | "write" },
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<RepoToken>> {
	return mintAccessToken(
		app,
		{
			installationId: input.installationId,
			repositoryId: input.repositoryId,
			permissions: { contents: input.contents, metadata: "read" },
		},
		fetchImpl,
	);
}

const repositorySchema = z.object({
	id: z.number().int().positive(),
	full_name: z.string().min(1),
	default_branch: z.string().min(1),
	private: z.boolean(),
	pushed_at: z.iso.datetime({ offset: true }).nullish(),
});

const repositoryPageSchema = z.object({
	repositories: z.array(repositorySchema),
});

/** A repository an installation can see. */
export interface GitHubInstallationRepository {
	repositoryId: string;
	fullName: string;
	defaultBranch: string;
	private: boolean;
	/** When it was last pushed to; absent when GitHub did not say. */
	pushedAt?: Date;
}

/**
 * Every repository the installation can see, read with a token that holds `metadata: read` and
 * nothing else. The token is used for this listing and dropped. A listing longer than
 * {@link MAX_LIST_PAGES} pages is refused (`unavailable`) rather than returned short, because a short
 * list would mark real repositories as removed.
 */
export async function listInstallationRepositories(
	app: GitHubAppCredentials,
	installationId: string,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<GitHubInstallationRepository[]>> {
	const minted = await mintAccessToken(app, { installationId, permissions: { metadata: "read" } }, fetchImpl);
	if (!minted.ok) return minted;
	const out: GitHubInstallationRepository[] = [];
	for (let page = 1; page <= MAX_LIST_PAGES; page++) {
		const res = await githubRequest({
			method: "GET",
			url: `${app.apiBaseUrl}/installation/repositories?per_page=${LIST_PAGE_SIZE}&page=${page}`,
			token: minted.value.token,
			schema: repositoryPageSchema,
			fetchImpl,
		});
		if (!res.ok) return res;
		for (const r of res.value.repositories) {
			out.push({
				repositoryId: String(r.id),
				fullName: r.full_name,
				defaultBranch: r.default_branch,
				private: r.private,
				...(r.pushed_at ? { pushedAt: new Date(r.pushed_at) } : {}),
			});
		}
		if (res.value.repositories.length < LIST_PAGE_SIZE) return gitOk(out);
	}
	return gitFailure("unavailable", `the installation lists more than ${MAX_LIST_PAGES * LIST_PAGE_SIZE} repositories`);
}

/**
 * What the pull-request loop does on a repository with a console-held token (spec §4.4):
 *   - `check`   — read the design file and report the plan check: `contents: read`, `checks: write`.
 *   - `propose` — commit `alethia.yaml` to a branch and open the pull request: `contents: write`,
 *                 `pull_requests: write`.
 *   - `comment` — keep the one plan-summary comment on a pull request current: `pull_requests: write`
 *                 and nothing else, so the comment path cannot touch the repository's contents.
 *   - `deploy`  — record an apply as a GitHub Deployment with its statuses: `deployments: write` and
 *                 nothing else, so the deployment path cannot touch the repository's contents.
 *   - `scan`    — read a source branch's head after a re-scan ended (GIT-G12): `contents: read` and
 *                 nothing else, so the re-scan path writes nothing.
 * Each adds `metadata: read`, and each is minted for ONE repository.
 */
export type PullRequestLoopAccess = "check" | "propose" | "comment" | "deploy" | "scan";

/** The permissions each {@link PullRequestLoopAccess} asks for, beside `metadata: read`. */
const LOOP_PERMISSIONS: Record<PullRequestLoopAccess, Record<string, "read" | "write">> = {
	check: { contents: "read", checks: "write" },
	propose: { contents: "write", pull_requests: "write" },
	comment: { pull_requests: "write" },
	deploy: { deployments: "write" },
	scan: { contents: "read" },
};

/**
 * A token the CONSOLE uses for the pull-request loop on one repository of an installation, checked
 * like every token here to be no wider than asked. It is used for the calls of one webhook delivery or
 * one job's end and dropped — never stored, never logged, and never handed to a job (a job's token is
 * {@link mintRepositoryToken}'s).
 */
export async function mintPullRequestLoopToken(
	app: GitHubAppCredentials,
	input: { installationId: string; repositoryId: string; access: PullRequestLoopAccess },
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<RepoToken>> {
	return mintAccessToken(
		app,
		{
			installationId: input.installationId,
			repositoryId: input.repositoryId,
			permissions: { ...LOOP_PERMISSIONS[input.access], metadata: "read" },
		},
		fetchImpl,
	);
}
