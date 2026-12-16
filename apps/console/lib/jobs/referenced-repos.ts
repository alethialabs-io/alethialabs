// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The repos a DEPLOY job's config snapshot names for GitOps: the apps-destination repo it froze at
// enqueue and each git-source add-on's chart repo. Shared by the runner's `git-token` route and the
// `gitops-binding` route (#9423), so the set a token may be minted for and the set a refresher may be
// bound to are read the same way.

/** The apps repo the snapshot froze at enqueue, under `repositories.apps_destination_repo`, or "". */
export function snapshotAppsRepo(snapshot: Record<string, unknown>): string {
	const repositories = snapshot.repositories;
	return typeof repositories === "object" &&
		repositories !== null &&
		"apps_destination_repo" in repositories &&
		typeof repositories.apps_destination_repo === "string"
		? repositories.apps_destination_repo
		: "";
}

/** The chart repos of the snapshot's git-source add-ons (`addons[].chartRepo` where `source` is "git"). */
export function snapshotGitChartRepos(snapshot: Record<string, unknown>): string[] {
	const addons = snapshot.addons;
	if (!Array.isArray(addons)) return [];
	const repos: string[] = [];
	for (const addon of addons) {
		if (
			typeof addon === "object" &&
			addon !== null &&
			"source" in addon &&
			addon.source === "git" &&
			"chartRepo" in addon &&
			typeof addon.chartRepo === "string"
		) {
			repos.push(addon.chartRepo);
		}
	}
	return repos;
}
