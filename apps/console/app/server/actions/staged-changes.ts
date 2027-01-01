"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { authorize } from "@/lib/authz/guard";
import { asRecord } from "@/lib/records";
import { assertDesignStoresNoNewCredentials } from "@/lib/cloud-providers/credential-knob-store";
import { assertDesignIdentitiesUsable } from "@/lib/cloud-providers/design-identities";
import { assertDataServiceLimits } from "@/lib/cloud-providers/data-service-limits-store";
import { assertServiceHostnamesUnclaimed } from "@/lib/projects/service-exposure";
import { withoutCredentials } from "@/lib/cloud-providers/credential-knobs";
import { withActorScope } from "@/lib/db";
import { guardComponentWrite } from "@/lib/management-mode/gate";
import { projectChanges } from "@/lib/db/schema";
import { clearBoardStaging } from "@/lib/proposals/board-staging";
import type { StagedChangePayload } from "@/types/jsonb.types";
// The differ is a PURE function, so it cannot be exported from this module: `"use server"` requires
// every export to be async. See lib/config-diff.ts.
import { diffConfig } from "@/lib/config-diff";
import {
	type CreateProjectInput,
	getProjectAsFormData,
	updateProjectDesign,
} from "./projects";

/**
 * The diff of a desired canvas config against an environment's live config: the rows the board
 * stages, and the components a board write speaks for.
 */
async function boardDiff(projectId: string, environmentId: string, data: CreateProjectInput) {
	const live = await getProjectAsFormData(projectId, environmentId)
		.then((r) => r.formData)
		.catch(() => null);
	return diffConfig(live, data);
}

/**
 * Replace an environment's staged changes with the diff of the desired canvas config against
 * that environment's live config — so the Pending Changes bar is durable + shared across sessions.
 * A change a proposal decision staged (the CLI, an agent) that the diff does not cover is KEPT, not
 * replaced (#8826, `clearBoardStaging`).
 */
export async function stageChanges(
	projectId: string,
	environmentId: string,
	data: CreateProjectInput,
) {
	const actor = await authorize("edit", { type: "project", id: projectId });
	const owner = actor.userId;
	const rows = await boardDiff(projectId, environmentId, data);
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
		// The apply refuses a database or cache its cloud would not build; so does staging.
		await assertDataServiceLimits(tx, data, projectId);
		// So does a public address another environment of this organization serves (#10685).
		await assertServiceHostnamesUnclaimed(tx, data, { projectId, environmentId });
		await clearBoardStaging(tx, { projectId, environmentId }, rows);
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

/**
 * Clear an environment's staged changes (the Discard action). A proposal decision staged by the CLI
 * or an agent is kept (#8826): Discard drops the draft's changes, and that decision was never in the
 * draft. It leaves the staged changes when a decision takes it back.
 */
export async function discardStagedChanges(
	projectId: string,
	environmentId: string,
) {
	const actor = await authorize("edit", { type: "project", id: projectId });
	return withActorScope(actor, async (tx) => {
		await clearBoardStaging(tx, { projectId, environmentId }, []);
		return { success: true };
	});
}

/**
 * Apply the desired config to the environment's live component tables (updateProjectDesign) and
 * clear its staged rows — except a proposal decision the CLI or an agent staged that the applied
 * design does not cover, which stays staged for the board to show and take into its draft (#8826). The canvas is the source of truth, so the full desired config is passed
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
	// Read before the write: the diff against what was live is what this save speaks for.
	const rows = await boardDiff(projectId, environmentId, data);
	// The dock and the canvas are the console's design surface (the Design history's `surface`, #10694).
	await updateProjectDesign(projectId, environmentId, data, { surface: "console" });
	await withActorScope(actor, async (tx) => {
		await clearBoardStaging(tx, { projectId, environmentId }, rows);
	});
	return { success: true };
}
