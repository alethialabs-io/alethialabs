"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ARCHITECTURE BOARD'S DESIGN AND JOB WRITES, ON THE MUTATION CONTRACT (ADR 0005 §D4, #6119).
//
// Save, Stage, Deploy, Discard, Destroy and the Run menu's Plan and Detect drift all run functions that
// live with the project domain (`projects.ts`, `staged-changes.ts`) and that the CLI, the jobs API
// and the assistant call too, in their own shapes. These actions are the
// board's door to them: each parses its input, resolves the environment inside the actor's org
// (`resolveActiveEnvironmentId` joins the project's org, so a foreign project's id resolves to
// nothing and writes nothing), runs the SAME function every other caller runs — so each authorize,
// gate and refusal is the one that already exists — and answers an `ActionResult` whose refusals the
// board renders by kind.
//
// Each is a plain async function whose body builds its contract inline, so the action-boundary guard
// (scripts/check-action-boundary.mjs) follows it to the function it runs and on to its `authorize`.

import { z } from "zod";
import { tryDestroyProject, tryPlanProject, tryProvisionProject, tryQueueDriftDetection } from "@/app/server/actions/projects";
import { resolveActiveEnvironmentId } from "@/app/server/actions/resolve";
import { openChangePullRequest } from "@/app/server/actions/git/change-pr";
import { retrySync } from "@/app/server/actions/git/management-mode";
import { applyStagedChanges, discardStagedChanges, stageChanges } from "@/app/server/actions/staged-changes";
import { readDestroyTree } from "@/lib/rpc/procedures/canvas";
import { defineAction } from "@/lib/actions/define-action";
import { refusingCanvasWrite, returnedRefusalAsConflict } from "@/lib/canvas/write-refusals";
import { designSaveSchema, projectFormSchema } from "@/lib/validations/project-form.schema";

const uuid = z.string().uuid();

/** A project and one of its environments; a null environment means the project's default one. */
const environmentInput = z.object({
	projectId: uuid,
	environmentId: uuid.nullable(),
});

/** An environment's design write: the board's desired config for that environment. */
const designInput = environmentInput.extend({ design: projectFormSchema });

/**
 * A design SAVE: the same write, but the project may not have a cloud account yet (#7272) — a save
 * provisions nothing. A deploy keeps `designInput`, which requires one.
 */
const saveDesignInput = environmentInput.extend({ design: designSaveSchema });

/**
 * Saves the board's design to the environment WITHOUT provisioning it: it writes the live design
 * tables and then DELETES the environment's staged rows (`applyStagedChanges`). A UI-managed
 * board never stages a change itself — only a git-managed one does, through {@link stageDesignAction},
 * and there this save is refused — so the rows this clears are ones the CLI's design route staged.
 * Answers the environment it resolved.
 *
 * In a git-managed project the write is refused as a `conflict` with the `git_managed` code
 * (lib/management-mode/refusal.ts, decision M18) before anything is written, and the staged rows stay.
 */
export async function saveDesignAction(raw: z.input<typeof saveDesignInput>) {
	return defineAction({
		input: saveDesignInput,
		run: async ({ input }) =>
			refusingCanvasWrite(async () => {
				const environmentId = await resolveActiveEnvironmentId(input.projectId, input.environmentId);
				await applyStagedChanges(input.projectId, environmentId, input.design);
				return { environmentId };
			}),
	})(raw);
}

/**
 * Saves the board's design to the environment exactly as {@link saveDesignAction} does (the staged
 * rows are deleted here too), then queues its DEPLOY. A refused deploy (no cloud
 * account, a job already in flight, the job cap) is a `conflict` — the design IS saved by then, and
 * only the deploy was refused. Answers the environment and the queued job.
 */
export async function deployDesignAction(raw: z.input<typeof designInput>) {
	return defineAction({
		input: designInput,
		run: async ({ input }) => {
			const environmentId = await refusingCanvasWrite(async () => {
				const resolved = await resolveActiveEnvironmentId(input.projectId, input.environmentId);
				await applyStagedChanges(input.projectId, resolved, input.design);
				return resolved;
			});
			const { jobId } = await returnedRefusalAsConflict(() =>
				tryProvisionProject(input.projectId, undefined, undefined, environmentId),
			);
			return { environmentId, jobId };
		},
	})(raw);
}

/**
 * STAGES the board's design for the environment (#6937): replaces its staged rows with the diff of the
 * design against what the environment holds, and writes no component. This is how a git-managed
 * project's board hands its draft to the change pull request, whose file is rendered from the staged
 * rows (lib/git/change-pr/change-pr.ts). Allowed in either mode — staging touches only
 * `project_changes` — and it runs the same credential and identity checks a save does
 * (`stageChanges`). Answers the environment it resolved and how many rows are staged.
 */
export async function stageDesignAction(raw: z.input<typeof saveDesignInput>) {
	return defineAction({
		input: saveDesignInput,
		run: async ({ input }) =>
			refusingCanvasWrite(async () => {
				const environmentId = await resolveActiveEnvironmentId(input.projectId, input.environmentId);
				const { count } = await stageChanges(input.projectId, environmentId, input.design);
				return { environmentId, staged: count };
			}),
	})(raw);
}

/** A project, for the project-wide writes: a change pull request holds every environment. */
const projectInput = z.object({ projectId: uuid });

/**
 * Opens, or brings up to date, the change pull request of a git-managed project from everything
 * staged in it (#6937) — the board's door to `openChangePullRequest`, which authorizes `edit` on the
 * project and does the work. Its own refusals (`not_synced`, `unsupported_component`, a conflict, …)
 * are its ANSWER, `{ ok: false, reason }`, which the board words; only a failure of the call itself
 * (authorization, no answer) is a refusal of this action.
 */
export async function openChangePullRequestAction(raw: z.input<typeof projectInput>) {
	return defineAction({
		input: projectInput,
		run: async ({ input }) => openChangePullRequest(input.projectId),
	})(raw);
}

/**
 * Re-runs the last failed sync of a git-managed project — the board banner's "Retry sync" (#6937). The
 * board's door to `retrySync` (app/server/actions/git/management-mode.ts), which authorizes `edit` on
 * the project, refuses when nothing failed, and answers on the action contract itself.
 */
export async function retrySyncAction(raw: z.input<typeof projectInput>) {
	return retrySync(raw);
}

/** Clears the environment's staged changes (the pending-changes bar's Discard). */
export async function discardStagedDesignAction(raw: z.input<typeof environmentInput>) {
	return defineAction({
		input: environmentInput,
		run: async ({ input }) =>
			refusingCanvasWrite(async () => {
				const environmentId = await resolveActiveEnvironmentId(input.projectId, input.environmentId);
				await discardStagedChanges(input.projectId, environmentId);
				return { environmentId };
			}),
	})(raw);
}

/** A destroy names its environment: there is no "the default" to fall back onto. */
const destroyInput = z.object({ projectId: uuid, environmentId: uuid, cascade: z.boolean() });

/**
 * Queues the DESTROY of exactly the named environment — with `cascade`, every live tenant on the
 * cluster it owns too, tenants first. The target is resolved through the same read the dialog's
 * destroy tree came from (`readDestroyTree`: exact, inside the actor's org), NOT through
 * `resolveActiveEnvironmentId`, which falls back to the project's default environment — so a stale
 * id is a `not-found` and destroys nothing. A destroy that would orphan tenants without `cascade` is
 * a `conflict` naming them. Answers the environment and how many environments were queued.
 */
export async function destroyEnvironmentAction(raw: z.input<typeof destroyInput>) {
	return defineAction({
		input: destroyInput,
		run: async ({ input }) => {
			const { environmentId } = await refusingCanvasWrite(() =>
				readDestroyTree(input.projectId, input.environmentId),
			);
			const { jobs } = await returnedRefusalAsConflict(() =>
				tryDestroyProject(input.projectId, environmentId, null, { cascade: input.cascade }),
			);
			return { environmentId, queued: jobs.length };
		},
	})(raw);
}

const environmentJobInput = z.object({ projectId: uuid, environmentId: uuid });

/** Queues a PLAN of the environment (the Run menu); answers the queued job. */
export async function planEnvironmentAction(raw: z.input<typeof environmentJobInput>) {
	return defineAction({
		input: environmentJobInput,
		run: async ({ input }) => {
			const { jobId } = await returnedRefusalAsConflict(() =>
				tryPlanProject(input.projectId, null, input.environmentId),
			);
			return { jobId };
		},
	})(raw);
}

/** Queues a drift detection of the environment (the Run menu); answers the queued job. */
export async function detectDriftAction(raw: z.input<typeof environmentJobInput>) {
	return defineAction({
		input: environmentJobInput,
		run: async ({ input }) => {
			const { jobId } = await returnedRefusalAsConflict(() =>
				tryQueueDriftDetection(input.projectId, input.environmentId),
			);
			return { jobId };
		},
	})(raw);
}
