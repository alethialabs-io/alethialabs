// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database read behind a GitHub Deployment (spec git-app-pr-loop.md §4.4, GIT-G12): for one DEPLOY
// job's project and environment, the repository the project is managed from, the commit it was last
// synced to, and the environment's name and stage.
//
// SERVICE ROLE, KEYED BY THE JOB'S OWN ROWS, as the sync's store is (lib/git/sync/store.ts): this runs
// from the runner's status callback, where no user is known. The project is read by the job's
// `project_id` with the job's `org_id` as a predicate, the repository only through
// `projects.design_repo_id`, and the installation must be bound to that same org, active, and still
// list the repository. Anything else is "no Deployment": a UI-managed project, a project never synced,
// a removed repository or a suspended installation record nothing on GitHub.

import { and, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, projectEnvironments, projects } from "@/lib/db/schema";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";

/** Where and what one DEPLOY job's Deployment records. */
export interface DeploymentTarget {
	repo: GitRepoRef;
	registrationId: string | null;
	/** The merge commit the project's components were last synced to: the design the apply deployed. */
	sha: string;
	projectSlug: string;
	environmentName: string;
	production: boolean;
}

/** The facts {@link deploymentTargetFrom} decides over, as one joined row. */
export interface DeploymentTargetRow {
	managementMode: "ui" | "git";
	projectOrgId: string | null;
	projectSlug: string | null;
	projectName: string;
	lastSyncedSha: string | null;
	fullName: string;
	providerRepoId: string;
	removedAt: Date | null;
	installationId: string;
	registrationId: string | null;
	installationStatus: string;
	installationOrgId: string;
	environmentName: string;
	environmentStage: string;
}

/**
 * The target a joined row describes for a job of org `orgId`, or null when it records nothing. Pure, so
 * every refusal is tested without a database.
 */
export function deploymentTargetFrom(row: DeploymentTargetRow | undefined, orgId: string): DeploymentTarget | null {
	if (!row || row.managementMode !== "git") return null;
	if (row.projectOrgId !== orgId || row.installationOrgId !== orgId) return null;
	if (row.installationStatus !== "active" || row.removedAt !== null) return null;
	if (row.lastSyncedSha === null) return null;
	const [owner, name] = row.fullName.split("/");
	if (!owner || !name) return null;
	return {
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner, name },
		registrationId: row.registrationId,
		sha: row.lastSyncedSha,
		projectSlug: row.projectSlug ?? row.projectName,
		environmentName: row.environmentName,
		production: row.environmentStage === "production",
	};
}

/** The Deployment target of a DEPLOY job of org `orgId` on `projectId` / `environmentId`, or null. */
export async function loadDeploymentTarget(
	orgId: string,
	projectId: string,
	environmentId: string,
): Promise<DeploymentTarget | null> {
	const [row] = await getServiceDb()
		.select({
			managementMode: projects.management_mode,
			projectOrgId: projects.org_id,
			projectSlug: projects.slug,
			projectName: projects.project_name,
			lastSyncedSha: projects.last_synced_sha,
			fullName: gitInstallationRepos.full_name,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			removedAt: gitInstallationRepos.removed_at,
			installationId: gitInstallations.installation_id,
			registrationId: gitInstallations.registration_id,
			installationStatus: gitInstallations.status,
			installationOrgId: gitInstallations.org_id,
			environmentName: projectEnvironments.name,
			environmentStage: projectEnvironments.stage,
		})
		.from(projects)
		.innerJoin(gitInstallationRepos, eq(gitInstallationRepos.id, projects.design_repo_id))
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.innerJoin(
			projectEnvironments,
			and(eq(projectEnvironments.id, environmentId), eq(projectEnvironments.project_id, projects.id)),
		)
		.where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
		.limit(1);
	return deploymentTargetFrom(row, orgId);
}
