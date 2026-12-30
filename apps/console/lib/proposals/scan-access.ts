// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who may build on a repository scan: the one rule the Create project page and MCP's create_project
// share, because both reach it through the proposal read (lib/proposals/server.ts,
// `scanProposalState`). A scan's proposal carries the inferred stack and evidence lines quoted from
// the repository's files, so a scan is not enough to read it just because its job is visible:
//
//   - the person who started the scan may use it;
//   - anyone else may use it only when the organization's GitHub App reads that repository, which is
//     what makes it the organization's to read rather than the person's who scanned it.
//
// A repository the App cannot speak for (a GitLab or Bitbucket one, read with a person's own link,
// or a public one the App does not list) is the starter's alone.

import "server-only";
import { activeInstallationCovers, githubFullName } from "@/lib/git/github-app/connector-state";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";

/** Whether `actor` may use every one of `others`: the scans in a set that someone else started. */
export async function mayUseOthersScans(
	actor: { userId: string; orgId: string },
	others: readonly { id: string; repoUrl: string }[],
): Promise<boolean> {
	if (others.length === 0) return true;
	const hosts = configuredGitProviderHosts();
	for (const scan of others) {
		const fullName = githubFullName(scan.repoUrl, hosts);
		if (fullName === null) return false;
		if (!(await activeInstallationCovers(actor, fullName))) return false;
	}
	return true;
}

/**
 * Whether `actor` may read what a visible job holds about the repository it scanned: true for every
 * job that is not a repository scan, and for a scan under the rule above. A job read that returns a
 * scan's stored results (its execution metadata carries the repository digest) asks this, so the
 * digest is not readable around the rule through a generic job read.
 */
export async function mayReadScanJob(
	actor: { userId: string; orgId: string },
	job: { id: string; job_type: string; user_id: string; config_snapshot: unknown },
): Promise<boolean> {
	if (job.job_type !== "ANALYZE_REPO" || job.user_id === actor.userId) return true;
	const snapshot = job.config_snapshot;
	const repoUrl =
		typeof snapshot === "object" && snapshot !== null && "repo_url" in snapshot && typeof snapshot.repo_url === "string"
			? snapshot.repo_url
			: "";
	return mayUseOthersScans(actor, [{ id: job.id, repoUrl }]);
}
