"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's entry points into management mode (spec git-app-pr-loop.md §4.3, G7; #8485): read
// where a project's design lives, switch it ui ↔ git, cancel a waiting switch, and retry a failed
// sync. PDP-gated on the project, and bound to the addressed org before the PDP. The work itself is
// lib/management-mode/switch.ts and lib/git/sync/retry.ts; the CLI routes call the same functions.
// The Settings › General surface that calls these is components/settings/general/design-source.tsx (#6937).

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { authorize, currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { projects } from "@/lib/db/schema";
import { designTargetSchema } from "@/lib/management-mode/design-target";
import { type RetryOutcome, retrySync as retryProjectSyncOf, retryRefusalError } from "@/lib/git/sync/retry";
import {
	type CancelResult,
	cancelSwitchToGit,
	type ManagementState,
	readManagementState,
	startSwitchToGit,
	switchToUi,
} from "@/lib/management-mode/switch";
import { assertProjectInActorOrg } from "@/lib/promotions/org-binding";
import { sentence } from "@/i18n/sentences";

const projectInput = z.object({ projectId: z.string().uuid() });
const switchToGitInput = projectInput.extend({ target: designTargetSchema });
const switchToUiInput = projectInput.extend({ confirm: z.boolean() });
const rescanInput = projectInput.extend({ enabled: z.boolean() });

/** Authorizes `action` on project `projectId` after binding it to the caller's addressed org. */
async function projectActor(action: "view" | "edit", projectId: string): Promise<Actor> {
	await assertProjectInActorOrg(await currentActor(), projectId);
	return authorize(action, { type: "project", id: projectId });
}

/** Where project `projectId`'s design lives, any switch waiting, and its last sync. Needs `view`. */
export async function getProjectManagement(raw: z.input<typeof projectInput>): Promise<ActionResult<ManagementState>> {
	return defineAction({
		input: projectInput,
		run: async ({ input: { projectId } }) => readManagementState(await projectActor("view", projectId), projectId),
	})(raw);
}

/**
 * Starts a ui → git switch: records the repository, branch and path, and opens the pull request that
 * adds the design file. The project flips to git only after that pull request merges and its first
 * sync plans no change. Needs `edit`.
 */
export async function switchProjectToGit(raw: z.input<typeof switchToGitInput>): Promise<ActionResult<ManagementState>> {
	return defineAction({
		input: switchToGitInput,
		run: async ({ input: { projectId, target } }) => startSwitchToGit(await projectActor("edit", projectId), projectId, target),
	})(raw);
}

/** Cancels a waiting ui → git switch: closes its pull request if open, clears the target. Needs `edit`. */
export async function cancelProjectModeSwitch(raw: z.input<typeof projectInput>): Promise<ActionResult<CancelResult>> {
	return defineAction({
		input: projectInput,
		run: async ({ input: { projectId } }) => cancelSwitchToGit(await projectActor("edit", projectId), projectId),
	})(raw);
}

/**
 * Switches a git-managed project back to the console. Needs `edit` on the project,
 * `project:leave_git_mode` on it (owner-only by default; asked inside lib/management-mode/switch.ts),
 * and `confirm: true`.
 */
export async function switchProjectToUi(raw: z.input<typeof switchToUiInput>): Promise<ActionResult<ManagementState>> {
	return defineAction({
		input: switchToUiInput,
		run: async ({ input: { projectId, confirm } }) => switchToUi(await projectActor("edit", projectId), projectId, confirm),
	})(raw);
}

/**
 * Re-runs the last failed sync of a git-managed project (or of a switch's first sync): attempt N+1 of
 * the same merge commit, idempotent per merge commit. Refused when nothing failed. Needs `edit`.
 */
export async function retrySync(
	raw: z.input<typeof projectInput>,
): Promise<ActionResult<Extract<RetryOutcome, { ok: true }>>> {
	return defineAction({
		input: projectInput,
		run: async ({ input: { projectId } }) => {
			const actor = await projectActor("edit", projectId);
			const outcome = await retryProjectSyncOf(actor.orgId, projectId);
			if (!outcome.ok) throw retryRefusalError(outcome.reason);
			return outcome;
		},
	})(raw);
}

/**
 * Turns GIT-G12's re-scan on push on or off for project `projectId` (Settings › General, #6937): the
 * opt-in column only. The trigger (lib/git/rescan/**) still refuses a Hobby org and a project that is
 * not git-managed, whatever it says, as the CLI's settings route documents. Needs `edit`.
 */
export async function setRescanOnPush(raw: z.input<typeof rescanInput>): Promise<ActionResult<{ rescanOnPush: boolean }>> {
	return defineAction({
		input: rescanInput,
		run: async ({ input: { projectId, enabled } }) => {
			const actor = await projectActor("edit", projectId);
			const [row] = await getServiceDb()
				.update(projects)
				.set({ rescan_on_push: enabled, updated_at: new Date() })
				.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId)))
				.returning({ rescanOnPush: projects.rescan_on_push });
			if (!row) throw new ActionRefusal("not-found", sentence("projectNotFound"));
			return { rescanOnPush: row.rescanOnPush };
		},
	})(raw);
}
