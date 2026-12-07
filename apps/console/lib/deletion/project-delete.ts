// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// DELETING A PROJECT — the one implementation (#8877). The console's Danger Zone (`deleteProject`,
// app/server/actions/projects.ts), the CLI (`alethia project delete`, app/api/cli/projects/[id]/delete)
// and the MCP `request_project_delete` tool all end in `deleteProjectIn` below, inside the caller's
// transaction, so the blocker re-check on confirm and the delete itself are one code path whatever
// the caller.
//
// A delete removes the project record; child rows (environments, components, promotions, drift)
// cascade and jobs keep their history with a null project; the state objects they named are removed
// after the commit (./state-copies.ts). It destroys NO cloud infrastructure, so it
// refuses while anything blocks it (`listDeleteBlockers`, lib/deletion/list.ts — the same list the
// dialog, the CLI and MCP show before the person confirms).
//
// A project-delete APPROVAL (an agent's or a service token's request, ./project-delete-request.ts)
// names no environment and no job. It is bound to `projectDeleteDigest`: the project's identity and
// its blocker list as they were when it was requested. A rename, or anything that now blocks the
// delete, changes the digest and supersedes the approval (lib/approvals/binding.ts).

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { organization, projects } from "@/lib/db/schema";
import type { DeleteBlocker } from "./blockers";
import { type BlockerDb, listDeleteBlockers, type StateReader } from "./list";
import { projectStateKeys } from "./state-copies";
import { stateResources } from "./state-resources";

/** The project a delete is about, as its confirmation and its approval name it. */
export interface ProjectDeleteSubject {
	projectId: string;
	orgId: string;
	projectName: string;
	/** The org's URL slug; null for a workspace that has none (a personal one). */
	orgSlug: string | null;
}

/**
 * `org/project`: what a person types to confirm a project delete from the CLI, and what an approval
 * card names. A workspace without an org slug has nothing to put before the slash, so it is the
 * project's name alone.
 */
export function projectDeleteRef(s: Pick<ProjectDeleteSubject, "orgSlug" | "projectName">): string {
	return s.orgSlug ? `${s.orgSlug}/${s.projectName}` : s.projectName;
}

/** Reads project `projectId` with its org's slug, or null when there is no such project. */
export async function readProjectDeleteSubject(db: Pick<BlockerDb, "select">, projectId: string): Promise<ProjectDeleteSubject | null> {
	const [row] = await db
		.select({
			projectId: projects.id,
			orgId: projects.org_id,
			projectName: projects.project_name,
			orgSlug: organization.slug,
		})
		.from(projects)
		.leftJoin(organization, eq(organization.id, projects.org_id))
		.where(eq(projects.id, projectId))
		.limit(1);
	// A project with no org is a legacy row no caller can be bound to; it is not found.
	if (!row?.orgId) return null;
	return { projectId: row.projectId, orgId: row.orgId, projectName: row.projectName, orgSlug: row.orgSlug ?? null };
}

/** A blocker as the digest names it: its kind and its id, never its (changing) resource count. */
function blockerKey(b: DeleteBlocker): string {
	return b.kind === "environment" ? `environment:${b.environmentId}` : `runner:${b.runnerId}`;
}

/**
 * The SHA-256 hex a project-delete approval is bound to: the org, the project, its name, and the
 * blockers that stood when it was requested (none, for a request that may be approved at all).
 */
export function projectDeleteDigest(
	subject: Pick<ProjectDeleteSubject, "orgId" | "projectId" | "projectName">,
	blockers: readonly DeleteBlocker[],
): string {
	const canonical = JSON.stringify({
		kind: "delete_project",
		org_id: subject.orgId,
		project_id: subject.projectId,
		project_name: subject.projectName,
		blockers: blockers.map(blockerKey).sort(),
	});
	return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The project as it stands now and its blockers, with the digest a request made now would carry; null
 * when the project is gone.
 */
export async function currentProjectDelete(
	db: BlockerDb,
	projectId: string,
	read: StateReader = stateResources,
): Promise<{ subject: ProjectDeleteSubject; blockers: DeleteBlocker[]; digest: string } | null> {
	const subject = await readProjectDeleteSubject(db, projectId);
	if (!subject) return null;
	const blockers = await listDeleteBlockers(db, { kind: "project", projectId }, read);
	return { subject, blockers, digest: projectDeleteDigest(subject, blockers) };
}

/**
 * What deleting answered: the project's name as it was and the state objects it orphaned (for the
 * caller to remove once the transaction commits, ./state-copies.ts), or the blockers that refused it.
 */
export type ProjectDeleteOutcome =
	| { ok: true; name: string | undefined; stateKeys: string[] }
	| { ok: false; blockers: DeleteBlocker[] };

/**
 * Deletes project `projectId` in transaction `tx`, after asking the blocker list again: the dialog's
 * (or the CLI's) list is a courtesy, this is the rule. Refusal is RETURNED with the blockers, never
 * thrown (#4644). The caller has authorized the delete and records it in Activity once this returns,
 * and removes `stateKeys` after the commit (`removeStateCopies`).
 */
export async function deleteProjectIn(tx: Tx, projectId: string): Promise<ProjectDeleteOutcome> {
	const blockers = await listDeleteBlockers(tx, { kind: "project", projectId });
	if (blockers.length > 0) return { ok: false, blockers };
	// Read before the delete: the environment and Fabric rows that name the state objects cascade.
	const stateKeys = await projectStateKeys(tx, projectId);
	// CASCADE handles all component tables. `returning` is the name as it was at the delete.
	const [gone] = await tx.delete(projects).where(eq(projects.id, projectId)).returning({ name: projects.project_name });
	return { ok: true, name: gone?.name, stateKeys };
}
