// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub App read token for one repository of an org (GIT-G4, spec §4.5): a repository an App
// installation bound to the org lists gets an installation token narrowed to that ONE repository and
// to `contents: read`, never a person's OAuth token. Two callers share it so they cannot diverge: the
// runner's per-job `git-token` route, and the in-cluster ArgoCD refresher's
// `gitops/credentials/token` route (#9423).
//
// Which installation answers is read from our own rows, keyed on the caller's org — never on anything
// the caller sent beyond the repository URL its route has already checked it may name. The
// token itself comes from `mintTokenForBoundRepo`, the one door for installation tokens, which
// re-checks the binding, the installation's status and the repository's membership before asking
// GitHub, and checks GitHub's answer is no wider than asked.
//
// A repository no installation of the org lists gets no token at all: neither route falls back to
// the owner's OAuth link (#8231).

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitInstallations } from "@/lib/db/schema";
import { mintTokenForBoundRepo } from "@/lib/git/github-app/repo-token";
import type { GitProviderFailureReason, GitRepoRef } from "@/lib/git/provider/git-provider";

/** A GitHub repository as a URL names it: the `owner/name` pair, `.git` dropped. */
export interface GitHubRepoName {
	owner: string;
	name: string;
}

/**
 * The `owner/name` a github.com remote names, or null when its path is not exactly two segments.
 * Reads the three remote forms the route's host resolver accepts — `https://`, `ssh://` and the
 * scp-style `git@github.com:owner/repo` — and drops a trailing `.git` and slashes. The host is not
 * checked here: the caller has already resolved it to github.com.
 */
export function githubRepoName(repoUrl: string): GitHubRepoName | null {
	const trimmed = repoUrl.trim();
	let path: string;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		try {
			path = new URL(trimmed).pathname;
		} catch {
			return null;
		}
	} else {
		const colon = trimmed.indexOf(":");
		if (colon < 0) return null;
		path = trimmed.slice(colon + 1);
	}
	const parts = path.replace(/^\/+|\/+$/g, "").split("/");
	if (parts.length !== 2) return null;
	const owner = parts[0] ?? "";
	const name = (parts[1] ?? "").replace(/\.git$/i, "");
	if (!owner || !name) return null;
	return { owner, name };
}

/** What the installation path answered for one repository. */
export type InstallationTokenOutcome =
	/** No active installation of the org lists the repository: the job gets no token (#8231). */
	| { kind: "not_installed" }
	/** An installation lists it and GitHub minted a token for that repository alone. */
	| { kind: "token"; token: string; expiresAt: Date }
	/**
	 * An installation lists it but no token could be minted. The route answers with an error rather
	 * than the owner's OAuth token: a repository the App covers is never reached with a user token.
	 */
	| { kind: "failed"; reason: GitProviderFailureReason; message: string };

/**
 * The installation and repository ids our rows hold for `owner/name` under `orgId`: the active
 * installation bound to the org whose repository list still names it. The name is compared without
 * case, as GitHub compares it. When two installations of one org list the same repository (the hosted
 * App and a self-registered one), the earliest binding answers, so the choice is stable.
 */
async function boundRepository(orgId: string, repo: GitHubRepoName): Promise<GitRepoRef | null> {
	const fullName = `${repo.owner}/${repo.name}`.toLowerCase();
	const [row] = await getServiceDb()
		.select({
			installation_id: gitInstallations.installation_id,
			provider_repo_id: gitInstallationRepos.provider_repo_id,
		})
		.from(gitInstallationRepos)
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.where(
			and(
				// The org predicate is what scopes this service-role read: the caller is a runner, not a person.
				eq(gitInstallations.org_id, orgId),
				eq(gitInstallations.status, "active"),
				isNull(gitInstallationRepos.removed_at),
				sql`lower(${gitInstallationRepos.full_name}) = ${fullName}`,
			),
		)
		.orderBy(asc(gitInstallations.created_at))
		.limit(1);
	if (!row) return null;
	return {
		installationId: row.installation_id,
		repositoryId: row.provider_repo_id,
		owner: repo.owner,
		name: repo.name,
	};
}

/**
 * The installation token `orgId` gets for the github.com repository `repoUrl`, read access only —
 * every caller clones or fetches; none pushes with the token. See {@link InstallationTokenOutcome}
 * for the three answers.
 */
export async function githubReadTokenForOrg(
	orgId: string,
	repoUrl: string,
): Promise<InstallationTokenOutcome> {
	const name = githubRepoName(repoUrl);
	if (!name) return { kind: "not_installed" };
	const repo = await boundRepository(orgId, name);
	if (!repo) return { kind: "not_installed" };
	const minted = await mintTokenForBoundRepo({ orgId, repo, contents: "read" });
	if (!minted.ok) return { kind: "failed", reason: minted.reason, message: minted.message };
	return { kind: "token", token: minted.value.token, expiresAt: minted.value.expiresAt };
}
