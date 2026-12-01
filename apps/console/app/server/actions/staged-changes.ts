"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { authorize } from "@/lib/authz/guard";
import { asRecord } from "@/lib/records";
import { assertDesignStoresNoNewCredentials } from "@/lib/cloud-providers/credential-knob-store";
import { assertDesignIdentitiesUsable } from "@/lib/cloud-providers/design-identities";
import { withoutCredentials } from "@/lib/cloud-providers/credential-knobs";
import { withActorScope } from "@/lib/db";
import { guardComponentWrite } from "@/lib/management-mode/gate";
import { projectChanges } from "@/lib/db/schema";
import type { StagedChangePayload } from "@/types/jsonb.types";
// The differ is a PURE function, so it cannot be exported from this module: `"use server"` requires
// every export to be async. See lib/config-diff.ts.
import { diffConfig } from "@/lib/config-diff";
import {
	type CreateProjectInput,
	getProjectAsFormData,
	updateProjectDesign,
} from "./projects";

/** Scopes the staging rows to one (project, environment) — the canvas always edits the env in
 * `?environment_id=`, so each environment owns its own pending diff. */
function changeScope(projectId: string, environmentId: string) {
	return and(
		eq(projectChanges.project_id, projectId),
		eq(projectChanges.environment_id, environmentId),
	);
}

/**
 * Replace an environment's staged changes with the diff of the desired canvas config against
 * that environment's live config — so the Pending Changes bar is durable + shared across sessions.
 */
export async function stageChanges(
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
) {
	const actor = await authorize("edit", { type: "project", id: projectId });
	const owner = actor.userId;
	const live = await getProjectAsFormData(projectId, environmentId)
		.then((r) => r.formData)
		.catch(() => null);
	const rows = diffConfig(live, data);
	return withActorScope(actor, async (tx) => {
		// The staged diff is persisted too (project_changes), so a credential in provider_config would
		// be stored in plaintext here before it ever reached a component row. Same guard as the
		// apply (#5565).
		await assertDesignStoresNoNewCredentials(tx, projectId, data);
		// The apply runs the same identity check (updateProjectDesign); refusing at staging means a
		// design the caller could never apply is not left in the tray for someone else to apply.
		await assertDesignIdentitiesUsable(tx, data, {
			orgId: actor.orgId,
			personalAuthorId: personalIdentityAuthor(actor),
			existing: { projectId, environmentId },
		});
		await tx.delete(projectChanges).where(changeScope(projectId, environmentId));
		if (rows.length)
			await tx.insert(projectChanges).values(
				rows.map((r) => ({
					project_id: projectId,
					environment_id: environmentId,
					user_id: owner,
					...r,
					// The payload is a display copy of the component. A legacy credential that passed the
					// guard above (already stored, unchanged) must not be written a SECOND time, in
					// plaintext, into project_changes — so it is omitted here (#5565).
					payload: r.payload ? withoutCredentials(r.component_type, r.payload) : r.payload,
				})),
			);
		return { count: rows.length };
	});
}

/** Clear an environment's staged changes (the Discard action). */
export async function discardStagedChanges(
	projectId: string,
	environmentId: string,
) {
	const actor = await authorize("edit", { type: "project", id: projectId });
	return withActorScope(actor, async (tx) => {
		await tx.delete(projectChanges).where(changeScope(projectId, environmentId));
		return { success: true };
	});
}

/**
 * Apply the desired config to the environment's live component tables (updateProjectDesign) and
 * clear its staged rows. The canvas is the source of truth, so the full desired config is passed
 * in; the staged rows are the durable record of *what* changed for the bar.
 *
 * Refused in a git-managed project (`GitManagedWriteRefusedError`, decision M18): there the file is
 * the design's truth, so a canvas edit stays staged and becomes a pull request instead. Staging
 * (`stageChanges`) and discarding (`discardStagedChanges`) touch only `project_changes` and are
 * allowed in either mode.
 */
export async function applyStagedChanges(
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
) {
	const actor = await authorize("edit", { type: "project", id: projectId });
	await guardComponentWrite(actor, projectId, "edit");
	await updateProjectDesign(projectId, environmentId, data);
	await withActorScope(actor, async (tx) => {
		await tx.delete(projectChanges).where(changeScope(projectId, environmentId));
	});
	return { success: true };
}
