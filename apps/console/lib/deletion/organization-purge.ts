// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT AN ORGANIZATION DELETE LEAVES BEHIND (#6927). Deleting an organization goes through better-auth
// (`/organization/delete`), which removes the `organization` row and what has a foreign key to it
// (members, invitations, teams, billing). `projects.org_id` and `runners.org_id` carry NO foreign key
// to `organization` — they are a tenancy column, written by a trigger — so before this module every
// project of a deleted organization stayed in the database with its environments, designs and
// components, every self-operated runner row kept its token hash, and every tofu state object those
// rows named stayed in storage with nobody left who could address it. The design signed off on
// 2026-12-04 says the delete "removes acme, its projects, cloud accounts, members and history".
//
// WHY IT IS SAFE TO REMOVE. It runs only after the delete went through, and the delete runs only when
// nothing blocks it (./list.ts): no environment of any project holds resources Alethia manages, and
// no runner Alethia deployed holds any. Every state object removed is empty, or a RELEASED
// environment's read-only copy whose person downloaded it before the release ran.
//
// ORDER. AFTER better-auth answered the delete: better-auth holds deletion to the org's owner, so
// purging first would strip an admin's org of its projects and then be refused. A purge that fails
// after the delete leaves rows no one can reach, which is logged and does not report the delete as
// failed — the same rule ./state-copies.ts follows for a project.
//
// Cloud accounts (`cloud_identities`) are NOT removed here: disconnecting one has its own path
// (lib/cloud-providers/connections.ts) and is left to it.

import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { projects, runners } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { runnerStateKey } from "@/lib/storage/tofu-state";
import { projectStateKeys, removeStateCopies } from "./state-copies";

/** What a purge removed: the projects and runner rows deleted, and the state objects they named. */
export interface OrganizationPurge {
	projectIds: string[];
	runnerIds: string[];
	stateKeys: string[];
}

/**
 * Deletes, in transaction `tx`, every project of organization `orgId` (their environments, Fabrics
 * and components cascade; jobs keep their history with a null project) and every self-operated
 * runner registered or deployed in it. Returns the state objects those rows named, read before the
 * delete because the rows that name them cascade away. Managed (fleet) runners are never touched.
 */
export async function purgeOrganizationRowsIn(tx: Tx, orgId: string): Promise<OrganizationPurge> {
	const orgProjects = await tx.select({ id: projects.id }).from(projects).where(eq(projects.org_id, orgId));
	const orgRunners = await tx
		.select({ id: runners.id })
		.from(runners)
		.where(and(eq(runners.org_id, orgId), eq(runners.operator, "self")));
	const keys = new Set<string>();
	// One after the other: every read runs on the transaction's one connection.
	for (const p of orgProjects) {
		for (const key of await projectStateKeys(tx, p.id)) keys.add(key);
	}
	for (const r of orgRunners) keys.add(runnerStateKey(r.id));
	const projectIds = orgProjects.map((p) => p.id);
	const runnerIds = orgRunners.map((r) => r.id);
	if (projectIds.length > 0) await tx.delete(projects).where(inArray(projects.id, projectIds));
	if (runnerIds.length > 0) await tx.delete(runners).where(inArray(runners.id, runnerIds));
	return { projectIds, runnerIds, stateKeys: [...keys] };
}

/**
 * Purges what organization `orgId` left behind once its delete went through: its project and runner
 * rows in one transaction, then the state objects they named. Never throws — the organization is
 * already gone, so a failure here is logged with the org id, not reported as a failed delete.
 */
export async function purgeDeletedOrganization(
	db: Pick<Db, "transaction">,
	orgId: string,
	removeStates: (keys: readonly string[]) => Promise<void> = removeStateCopies,
): Promise<OrganizationPurge | null> {
	let purge: OrganizationPurge;
	try {
		purge = await db.transaction((tx) => purgeOrganizationRowsIn(tx, orgId));
	} catch (error) {
		log.error("deletion: a deleted organization's projects and runners were not removed", {
			orgId,
			error: String(error),
		});
		return null;
	}
	await removeStates(purge.stateKeys);
	return purge;
}
