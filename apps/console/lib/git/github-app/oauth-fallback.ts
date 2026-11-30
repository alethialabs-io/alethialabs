// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The OAuth-token fallback for GitHub repository reads, and the projects that still depend on it
// (#7011, decision M27).
//
// Repository reads use an installation token of the Alethia Cloud GitHub App (repo-token.ts, and the
// runner's git-token route through `installationTokenForJob`). The sign-in stopped asking for the
// OAuth `repo` scope, but accounts that granted it before still hold a token that carries it. Until
// their org installs the App, a github.com repository no installation lists is read with that token,
// and the project shows a notice asking for the install (components/projects/github-app-install-notice.tsx).
//
// TEMPORARY (#8231). The fallback ends 30 days after #7011 reaches production. Removing it is ONE line: make
// `githubOAuthRepoFallbackEnabled` return false. A github.com repository no installation covers then
// gets no token. The follow-up issue that does this also deletes the notice and this file.

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { githubRepoName } from "@/app/api/jobs/[id]/git-token/installation-token";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, projectRepositories, projectSourceRepos } from "@/lib/db/schema";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { type GitProviderHosts, resolveGitProvider } from "@/lib/git/provider-host";

/**
 * Whether a github.com repository that no App installation lists may still be read with the job
 * owner's OAuth token. THE switch for the fallback: flip it to false to remove it.
 */
export function githubOAuthRepoFallbackEnabled(): boolean {
	return true;
}

/**
 * The github.com repositories among `repoUrls`, as lower-case `owner/name`, that are not in
 * `covered` (the lower-case full names an active installation lists). Pure. Each repository is
 * reported once, in the order first seen. A URL on another provider, or one whose host cannot be
 * read, is not GitHub's and is never reported.
 */
export function uncoveredGitHubRepos(
	repoUrls: readonly string[],
	covered: ReadonlySet<string>,
	hosts: GitProviderHosts,
): string[] {
	const out: string[] = [];
	for (const url of repoUrls) {
		const resolved = resolveGitProvider(url, hosts);
		if (!resolved.ok || resolved.provider !== "github") continue;
		const name = githubRepoName(url);
		if (!name) continue;
		const fullName = `${name.owner}/${name.name}`.toLowerCase();
		if (!covered.has(fullName) && !out.includes(fullName)) out.push(fullName);
	}
	return out;
}

/** The lower-case `owner/name` of `owner/name` candidates an active installation of `orgId` lists. */
async function coveredFullNames(orgId: string, candidates: readonly string[]): Promise<Set<string>> {
	if (candidates.length === 0) return new Set();
	const rows = await getServiceDb()
		.select({ full_name: gitInstallationRepos.full_name })
		.from(gitInstallationRepos)
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.where(
			and(
				// The org predicate is what scopes this service-role read.
				eq(gitInstallations.org_id, orgId),
				eq(gitInstallations.status, "active"),
				isNull(gitInstallationRepos.removed_at),
				inArray(sql`lower(${gitInstallationRepos.full_name})`, [...candidates]),
			),
		);
	return new Set(rows.map((r) => r.full_name.toLowerCase()));
}

/**
 * The github.com repositories of one project (its GitOps apps repo and its source repos) that no
 * active installation of the project's org lists, so they are read through the OAuth fallback.
 * Empty when the fallback is off, or when every GitHub repository of the project is covered.
 *
 * `projectId` must already be one the caller may see (the project layout resolves it under the
 * person's scope); the reads are keyed on it and on the org its own rows carry.
 */
export async function projectGitHubReposOnOAuthFallback(projectId: string): Promise<string[]> {
	if (!githubOAuthRepoFallbackEnabled()) return [];
	const db = getServiceDb();
	const [apps, sources] = await Promise.all([
		db
			.select({ org_id: projectRepositories.org_id, url: projectRepositories.apps_destination_repo })
			.from(projectRepositories)
			.where(eq(projectRepositories.project_id, projectId)),
		db
			.select({ org_id: projectSourceRepos.org_id, url: projectSourceRepos.repo_url })
			.from(projectSourceRepos)
			.where(eq(projectSourceRepos.project_id, projectId)),
	]);
	const rows = [...apps, ...sources];
	const orgId = rows[0]?.org_id;
	if (!orgId) return [];
	const urls = rows.flatMap((r) => (r.url ? [r.url] : []));
	const hosts = configuredGitProviderHosts();
	const candidates = uncoveredGitHubRepos(urls, new Set(), hosts);
	const covered = await coveredFullNames(orgId, candidates);
	return uncoveredGitHubRepos(urls, covered, hosts);
}
