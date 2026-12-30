// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Binding an App installation to ONE Alethia org, and keeping its repository list (spec §4.5, §4.6).
//
// ONE INSTALLATION, ONE ORG. The database is what enforces it, not this file: the unique index
// `uq_git_installations_app_installation` covers (App, installation id) across every org, and the
// `git_installations_org_is_fixed` trigger refuses moving a bound row (lib/db/programmables.sql). The
// write runs on the app role under the binding org's scope, so the row bound to ANOTHER org is not
// even visible here — re-binding it is an insert, the insert hits the unique index, and that
// violation is mapped onto the `bound_to_another_org` refusal. Nothing here reads the other org's row.
//
// Re-running the callback for an installation already bound to THIS org is an update, not a refusal:
// it refreshes the account, the permission snapshot and the repository list.

import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import { withActorScope } from "@/lib/db";
import { causeChain, pgErrorCode } from "@/lib/db/pg-error";
import { type GitInstallationStatus, gitInstallationRepos, gitInstallations } from "@/lib/db/schema";
import type { GitInstallationPermissions } from "@/types/jsonb.types";
import type { GitHubInstallation, GitHubInstallationRepository } from "./app-client";

/** The unique index that makes one installation bindable to one org only. */
export const ONE_ORG_PER_INSTALLATION_INDEX = "uq_git_installations_app_installation";

/** Who is binding, and to which org. `orgId` is the org the binding lands in. */
export interface BindingActor {
	userId: string;
	orgId: string;
}

/** The outcome of {@link bindInstallation}. */
export type BindingResult =
	| { ok: true; gitInstallationId: string; created: boolean }
	| { ok: false; reason: "bound_to_another_org" };

/** Whether a driver error is the one-org-per-installation unique violation. */
export function isBoundElsewhereViolation(err: unknown): boolean {
	if (pgErrorCode(err) !== "23505") return false;
	return causeChain(err).some((link) => {
		if (typeof link !== "object" || link === null) return false;
		if ("constraint_name" in link && link.constraint_name === ONE_ORG_PER_INSTALLATION_INDEX) return true;
		return link instanceof Error && link.message.includes(ONE_ORG_PER_INSTALLATION_INDEX);
	});
}

/** The permission snapshot as the column stores it. */
function permissionSnapshot(installation: GitHubInstallation): GitInstallationPermissions {
	return { ...installation.permissions };
}

/**
 * Binds `installation` to `actor.orgId`, or refreshes the binding when it is already this org's, and
 * replaces its repository list with `repositories`: rows for repositories it lists are created or
 * revived, rows for repositories it no longer lists are marked `removed_at` and kept.
 *
 * `registrationId` is the App's registration (null for the hosted App). The installation's status is
 * `suspended` when GitHub says it is suspended, `active` otherwise.
 */
export async function bindInstallation(input: {
	actor: BindingActor;
	registrationId: string | null;
	installation: GitHubInstallation;
	repositories: GitHubInstallationRepository[];
}): Promise<BindingResult> {
	const { actor, registrationId, installation, repositories } = input;
	const status: GitInstallationStatus = installation.suspended ? "suspended" : "active";
	const registrationMatch =
		registrationId === null
			? isNull(gitInstallations.registration_id)
			: eq(gitInstallations.registration_id, registrationId);
	try {
		return await withActorScope(actor, async (tx): Promise<BindingResult> => {
			const [existing] = await tx
				.select({ id: gitInstallations.id })
				.from(gitInstallations)
				// The org predicate repeats what row security already does, so that a console whose app
				// role is misconfigured as BYPASSRLS still cannot update another org's binding.
				.where(
					and(
						registrationMatch,
						eq(gitInstallations.installation_id, installation.installationId),
						eq(gitInstallations.org_id, actor.orgId),
					),
				)
				.limit(1);
			const fields = {
				account_id: installation.account.id,
				account_login: installation.account.login,
				account_type: installation.account.type,
				repository_selection: installation.repositorySelection,
				permissions: permissionSnapshot(installation),
				status,
				updated_at: new Date(),
			};
			let gitInstallationId: string;
			let created: boolean;
			if (existing) {
				await tx.update(gitInstallations).set(fields).where(eq(gitInstallations.id, existing.id));
				gitInstallationId = existing.id;
				created = false;
			} else {
				const [row] = await tx
					.insert(gitInstallations)
					.values({
						...fields,
						registration_id: registrationId,
						installation_id: installation.installationId,
						org_id: actor.orgId,
						installed_by: actor.userId,
					})
					.returning({ id: gitInstallations.id });
				if (!row) throw new Error("git_installations insert returned no row");
				gitInstallationId = row.id;
				created = true;
			}

			if (repositories.length > 0) {
				await tx
					.insert(gitInstallationRepos)
					.values(
						repositories.map((r) => ({
							git_installation_id: gitInstallationId,
							provider_repo_id: r.repositoryId,
							full_name: r.fullName,
							default_branch: r.defaultBranch,
							private: r.private,
							pushed_at: r.pushedAt ?? null,
						})),
					)
					.onConflictDoUpdate({
						target: [gitInstallationRepos.git_installation_id, gitInstallationRepos.provider_repo_id],
						set: {
							full_name: sql`excluded.full_name`,
							default_branch: sql`excluded.default_branch`,
							private: sql`excluded.private`,
							// A push stamped since the listing is kept: GREATEST ignores a null.
							pushed_at: sql`greatest(${gitInstallationRepos.pushed_at}, excluded.pushed_at)`,
							removed_at: null,
							updated_at: new Date(),
						},
					});
			}
			await tx
				.update(gitInstallationRepos)
				.set({ removed_at: new Date(), updated_at: new Date() })
				.where(
					and(
						eq(gitInstallationRepos.git_installation_id, gitInstallationId),
						isNull(gitInstallationRepos.removed_at),
						notInArray(
							gitInstallationRepos.provider_repo_id,
							repositories.map((r) => r.repositoryId),
						),
					),
				);
			return { ok: true, gitInstallationId, created };
		});
	} catch (err) {
		if (isBoundElsewhereViolation(err)) return { ok: false, reason: "bound_to_another_org" };
		throw err;
	}
}
