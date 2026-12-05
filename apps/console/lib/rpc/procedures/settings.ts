// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE GENERAL-SETTINGS READS (ADR 0005 D1, #6128). The org's and the project's General settings,
// served over GET and prefetched in-process by their pages, so the form paints with its values and
// issues no request of its own on first load.
//
// The bodies MOVED here from the `"use server"` modules that served them as actions:
//   · readOrgGeneral      ← app/server/actions/org-settings.ts getOrgSettings (deleted)
//   · readProjectGeneral  ← app/server/actions/projects.ts getProjectGeneral (deleted), with the
//                           page's own `resolveProjectId` folded in: the page addressed the project
//                           by slug and resolved it in a second round trip.
//   · readPreviewSettings ← app/server/actions/preview.ts getPreviewConfig, listProjectFabrics and
//                           listProjectGitCredentials (deleted) — one read, since the page shows all
//                           three together and the three each asked the PDP the same question.
// The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`), never
// the session's org.

import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { authorize } from "@/lib/authz/guard";
import type { Actor, ResourceRef } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import type { ManagementState } from "@/lib/management-mode/switch";
import {
	gitInstallationRepos,
	gitInstallations,
	jobs,
	projectChanges,
	projectFabrics,
	projectGitCredentials,
	projectPreviewConfig,
	projects,
} from "@/lib/db/schema";
import { type OrgSettings, orgSettingsForOrg } from "@/lib/org/settings";
import { query } from "@/lib/rpc/base";

/**
 * The org General-settings read's answer. The personal workspace is a real tenant with no
 * organization behind it — no name, no slug, no metadata to edit — so it is answered AS SUCH, not
 * as `null`: a `null` read the old page could not tell from "still loading", and it drew a skeleton
 * forever (F050).
 */
export type OrgGeneralRead =
	| { scope: "personal" }
	| { scope: "organization"; settings: OrgSettings };

/**
 * The addressed org's General-settings values. Any member may read them (the PDP's `view` on the
 * org, which also refuses a member whose membership is not active); a missing org row — deleted
 * between the address resolving and this read — is NOT_FOUND, never an empty form.
 */
export async function readOrgGeneral(actor: Actor): Promise<OrgGeneralRead> {
	if (actor.orgId === actor.userId) return { scope: "personal" };
	await authorize("view", { type: "org" });
	const settings = await orgSettingsForOrg(actor.orgId);
	if (!settings) throw new ActionRefusal("not-found", "This organization no longer exists.");
	return { scope: "organization", settings };
}

/**
 * The editable general fields of a project (project → Settings → General), with what the viewer may
 * do to them. The two decisions are the questions the writes themselves ask — `renameProject` and
 * `savePreviewConfig` authorize `project:edit`, `removeProject` authorizes `project:destroy` — so a
 * control the page disables is one the server would refuse (R6 F-11, `components/errors/manage-gate.ts`).
 */
export interface ProjectGeneral {
	id: string;
	project_name: string;
	slug: string | null;
	/** Whether the viewer may rename the project and change its preview settings (`project:edit`). */
	canManage: boolean;
	/** Whether the viewer may delete the project (`project:destroy`). */
	canDelete: boolean;
	/**
	 * Whether the viewer is read-only because the org's gifted plan ended (#8089), so a refusal says
	 * "Read-only on Hobby" rather than the role text (`manageReason`).
	 */
	readOnly?: boolean;
}

/**
 * The addressed project's General fields, by its slug in the addressed org — or `null` when no
 * project in that org has the slug (a stale link, a project renamed away, one deleted in another
 * tab). The page turns `null` into its 404; a project the caller may not see is FORBIDDEN.
 *
 * The slug resolves inside the addressed org EXPLICITLY (`org_id = actor.orgId`, under RLS as
 * well), and then the PDP's `view` on the project decides — so a project grant narrower than the org
 * is honoured, and a same-slug project in the caller's personal scope is never the answer.
 *
 * The edit and delete decisions are asked with `can()` (through `bulkCheck`), not `enforce()`: a
 * viewer who may only look is not recorded as denied for opening the page. A PDP that fails here
 * fails the read — the page then shows its error with a retry, never controls it guessed about.
 */
async function readProjectGeneral(
	actor: Actor,
	projectSlug: string,
): Promise<ProjectGeneral | null> {
	const row = await withActorScope(actor, async (tx) => {
		const [found] = await tx
			.select({ id: projects.id, project_name: projects.project_name, slug: projects.slug })
			.from(projects)
			// The ADDRESSED org's project, named explicitly. RLS alone admits two arms (`org_id =
			// current_org OR org_id = current_owner`), so inside an org the caller's PERSONAL projects
			// are visible too, and a personal project under the same slug could otherwise be the row
			// this answered — and the page's Rename and Delete would then act on it.
			.where(and(eq(projects.slug, projectSlug), eq(projects.org_id, actor.orgId)))
			.limit(1);
		return found ?? null;
	});
	if (!row) return null;
	await authorize("view", { type: "project", id: row.id });
	const project: ResourceRef = { type: "project", id: row.id };
	const [edit, destroy] = await getPdp().bulkCheck(actor, [
		{ action: "edit", resource: project },
		{ action: "destroy", resource: project },
	]);
	return {
		...row,
		canManage: edit?.allowed === true,
		canDelete: destroy?.allowed === true,
		// Present only when true, so an unaffected read is the shape it always was.
		...(actor.readOnly === "plan_lapsed" ? { readOnly: true } : {}),
	};
}

/** The project's preview-generator config row (`project_preview_config`), as stored. */
export type PreviewConfigRow = typeof projectPreviewConfig.$inferSelect;

/** A fabric a preview can be placed on. */
export interface PreviewFabricOption {
	id: string;
	name: string;
	region: string | null;
	status: (typeof projectFabrics.$inferSelect)["status"];
}

/** A project git credential, for the preview's ArgoCD credential picker. */
export interface PreviewGitCredentialOption {
	id: string;
	purpose: (typeof projectGitCredentials.$inferSelect)["purpose"];
	method: (typeof projectGitCredentials.$inferSelect)["method"];
}

/** Everything the project's Preview environments settings page shows. */
export interface PreviewSettingsRead {
	projectId: string;
	/** Whether the viewer may save these settings (`project:edit`, what `savePreviewConfig` asks). */
	canManage: boolean;
	/** The preview generator's config, or null when previews were never configured. */
	config: PreviewConfigRow | null;
	fabrics: PreviewFabricOption[];
	gitCredentials: PreviewGitCredentialOption[];
}

/**
 * The addressed project's preview settings, by its slug in the addressed org — or `null` when no
 * project there has the slug (the page's 404). One PDP `view` on the project gates all three reads,
 * which then run in one RLS-scoped transaction.
 */
async function readPreviewSettings(
	actor: Actor,
	projectSlug: string,
): Promise<PreviewSettingsRead | null> {
	const project = await readProjectGeneral(actor, projectSlug);
	if (!project) return null;
	return withActorScope(actor, async (tx) => {
		const [config] = await tx
			.select()
			.from(projectPreviewConfig)
			.where(eq(projectPreviewConfig.project_id, project.id))
			.limit(1);
		const fabrics = await tx
			.select({
				id: projectFabrics.id,
				name: projectFabrics.name,
				region: projectFabrics.region,
				status: projectFabrics.status,
			})
			.from(projectFabrics)
			.where(eq(projectFabrics.project_id, project.id))
			.orderBy(asc(projectFabrics.name));
		const gitCredentials = await tx
			.select({
				id: projectGitCredentials.id,
				purpose: projectGitCredentials.purpose,
				method: projectGitCredentials.method,
			})
			.from(projectGitCredentials)
			.where(eq(projectGitCredentials.project_id, project.id));
		return {
			projectId: project.id,
			canManage: project.canManage,
			config: config ?? null,
			fabrics,
			gitCredentials,
		};
	});
}

/** The input of {@link settingsRouter}'s project reads: the project's slug, as the URL carries it. */
const projectGeneralInput = z.object({ project: z.string().min(1).max(200) });

/**
 * The settings domain's reads (#6128). Each procedure starts from `query` in `@/lib/rpc/base`
 * (GET, typed refusals, the address's actor bound).
 */
/** A repository the org's GitHub App installation can write, for "Where the design lives". */
export interface DesignRepositoryOption {
	/** The repository row id (`git_installation_repos.id`), what a design target names. */
	id: string;
	fullName: string;
	defaultBranch: string;
}

/**
 * Settings › General "Where the design lives" (GIT-G7b, #6937; spec §4.3; founder rulings 2026-12-02):
 * the project's management state, the repositories the org's active installations can write, the
 * re-scan switch, the preconditions a ui → git switch is refused on (staged changes, a running job),
 * why a waiting switch's first sync refused it (in the sync check's words), and what the viewer may do.
 */
export interface DesignSourceSettings {
	management: ManagementState;
	repositories: DesignRepositoryOption[];
	rescanOnPush: boolean;
	stagedChanges: number;
	runningJobs: number;
	/** `SWITCH_REFUSAL_TEXT` of a refused first sync; null otherwise. */
	switchRefusalText: string | null;
	/** `project:edit`: switch to git, cancel a switch, change re-scan. */
	canEdit: boolean;
	/** `project:leave_git_mode`: switch back to the console (owner-only by default). */
	canLeaveGit: boolean;
}

/** A job that has not ended. */
const RUNNING_JOB_STATUSES = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/**
 * The design source settings of project `projectId`, as `actor` (whom the caller authorized for
 * `view`). Every row is bounded by the actor's org.
 */
async function readDesignSourceSettings(actor: Actor, projectId: string): Promise<DesignSourceSettings> {
	await authorize("view", { type: "project", id: projectId });
	// The management read and the sync vocabulary are the git loop's; loaded when read.
	const [{ readManagementState }, { SWITCH_REFUSAL_TEXT }] = await Promise.all([
		import("@/lib/management-mode/switch"),
		import("@/lib/git/sync/summary"),
	]);
	const management = await readManagementState(actor, projectId);
	const ref: ResourceRef = { type: "project", id: projectId };
	const [[edit, leave], repositories, counts] = await Promise.all([
		getPdp().bulkCheck(actor, [
			{ action: "edit", resource: ref },
			{ action: "leave_git_mode", resource: ref },
		]),
		getServiceDb()
			.select({ id: gitInstallationRepos.id, fullName: gitInstallationRepos.full_name, defaultBranch: gitInstallationRepos.default_branch })
			.from(gitInstallationRepos)
			.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
			.where(
				and(
					eq(gitInstallations.org_id, actor.orgId),
					eq(gitInstallations.status, "active"),
					isNull(gitInstallationRepos.removed_at),
				),
			)
			.orderBy(asc(gitInstallationRepos.full_name)),
		withActorScope(actor, async (tx) => {
			const [project] = await tx
				.select({ rescanOnPush: projects.rescan_on_push })
				.from(projects)
				.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId)))
				.limit(1);
			const [staged] = await tx.select({ n: count() }).from(projectChanges).where(eq(projectChanges.project_id, projectId));
			const [running] = await tx
				.select({ n: count() })
				.from(jobs)
				.where(and(eq(jobs.project_id, projectId), inArray(jobs.status, [...RUNNING_JOB_STATUSES])));
			return { rescanOnPush: project?.rescanOnPush ?? false, staged: staged?.n ?? 0, running: running?.n ?? 0 };
		}),
	]);
	const refusal = management.switch?.status === "refused" ? management.switch.reason : null;
	return {
		management,
		repositories,
		rescanOnPush: counts.rescanOnPush,
		stagedChanges: counts.staged,
		runningJobs: counts.running,
		switchRefusalText: refusal ? SWITCH_REFUSAL_TEXT[refusal] : null,
		canEdit: edit?.allowed === true,
		canLeaveGit: leave?.allowed === true,
	};
}

export const settingsRouter = {
	org: query.handler(({ context }) => readOrgGeneral(context.actor)),
	project: query
		.input(projectGeneralInput)
		.handler(({ context, input }) => readProjectGeneral(context.actor, input.project)),
	preview: query
		.input(projectGeneralInput)
		.handler(({ context, input }) => readPreviewSettings(context.actor, input.project)),
	/** Where the project's design lives, and what the viewer may change about it (#6937). */
	designSource: query
		.input(z.object({ projectId: z.string().uuid() }))
		.handler(({ context, input }) => readDesignSourceSettings(context.actor, input.projectId)),
};
