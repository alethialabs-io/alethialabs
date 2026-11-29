// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one door through which a job gets a GitHub token: an installation token for ONE repository,
// minted only when our own rows say this org may have it (spec §4.5, §4.6).
//
// Three things must hold before GitHub is even asked, and each is read from the database, never from
// the request: the installation is bound to the org the token is for; it is `active` (a
// `pending_owner`, `suspended` or `removed` installation mints nothing — the rule
// lib/db/schema/enums.ts leaves to this unit); and the repository is one the installation still lists
// (`removed_at` is null). Then `mintRepositoryToken` asks GitHub for that one repository and checks
// the answer is no wider than asked.
//
// Read on the service role with the org as an explicit predicate: the callers (the runner's
// git-token route, GIT-G4) are authenticated as a runner, not as a person, so there is no user scope
// to run under. The org predicate is what scopes it.

import { and, eq, isNull } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { type GitInstallationStatus, gitInstallationRepos, gitInstallations } from "@/lib/db/schema";
import {
	type GitProviderResult,
	type GitRepoRef,
	gitFailure,
	type RepoToken,
} from "@/lib/git/provider/git-provider";
import type { FetchLike } from "./api";
import { mintRepositoryToken } from "./app-client";
import { loadAppCredentialsFor } from "./credentials";

/** What a token is being asked for: which org's job, which repository, and how much of it. */
export interface RepoTokenRequest {
	orgId: string;
	repo: GitRepoRef;
	contents: "read" | "write";
}

/**
 * Why our own rows refuse a token, or null when they allow it. Pure, so the rule is tested without a
 * database: no installation bound to the org, an installation that is not `active`, or a repository
 * it does not (or no longer) list.
 */
export function repoTokenRefusal(
	installation: { status: GitInstallationStatus } | undefined,
	repository: { removed_at: Date | null } | undefined,
): string | null {
	if (!installation) return "no installation with that id is bound to this org";
	if (installation.status !== "active") return `the installation is ${installation.status}`;
	if (!repository) return "the installation does not list that repository";
	if (repository.removed_at !== null) return "the repository was removed from the installation";
	return null;
}

/**
 * Mints a token for one repository of one bound, active installation. Every refusal is a
 * {@link GitProviderResult} failure: `not_found` for a binding or repository our rows do not have,
 * `permission_denied` for an installation that is not active, `unavailable` when the App that made the
 * installation is no longer configured on this console.
 */
export async function mintTokenForBoundRepo(
	req: RepoTokenRequest,
	fetchImpl?: FetchLike,
): Promise<GitProviderResult<RepoToken>> {
	const db = getServiceDb();
	const [installation] = await db
		.select({
			id: gitInstallations.id,
			status: gitInstallations.status,
			registration_id: gitInstallations.registration_id,
		})
		.from(gitInstallations)
		.where(
			and(
				eq(gitInstallations.org_id, req.orgId),
				eq(gitInstallations.installation_id, req.repo.installationId),
			),
		)
		.limit(1);
	const [repository] = installation
		? await db
				.select({ removed_at: gitInstallationRepos.removed_at })
				.from(gitInstallationRepos)
				.where(
					and(
						eq(gitInstallationRepos.git_installation_id, installation.id),
						eq(gitInstallationRepos.provider_repo_id, req.repo.repositoryId),
						isNull(gitInstallationRepos.removed_at),
					),
				)
				.limit(1)
		: [];
	const refusal = repoTokenRefusal(installation, repository);
	if (refusal !== null || !installation) {
		const reason = installation && installation.status !== "active" ? "permission_denied" : "not_found";
		return gitFailure(reason, refusal ?? "no installation");
	}
	const app = await loadAppCredentialsFor(installation.registration_id);
	if (!app) return gitFailure("unavailable", "the App that made this installation is not configured");
	return mintRepositoryToken(
		app,
		{ installationId: req.repo.installationId, repositoryId: req.repo.repositoryId, contents: req.contents },
		fetchImpl,
	);
}
