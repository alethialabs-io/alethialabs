// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the "Alethia sync" check on a merge commit says (spec git-app-pr-loop.md §4.3 drift kind
// "merged but not applied", §4.6, risk 5): which of synced / awaiting approval / deploying / failed is
// true for the merge.
//
// Like the plan check (lib/git/pr-loop/summary.ts), it is rendered from an ALLOW-LIST — a closed
// outcome, environment names, closed reasons — parsed with STRICT schemas, so nothing a job or a
// refusal produced can reach a public repository's check. Names pass through the same `safeName`.

import { z } from "zod";
import { safeName } from "@/lib/git/pr-loop/summary";
import type { GitCheckConclusion } from "@/lib/git/provider/git-provider";
import { MERGE_APPROVAL_BLOCKERS } from "./conditions";

/** The check's name on GitHub. */
export const SYNC_CHECK_NAME = "Alethia sync";

/**
 * Why a merge was not synced. Closed; each is stated in fixed words.
 *
 *   - `design_failed`       — the merged file could not be read or planned.
 *   - `design_refused`      — the merged file plans with problems.
 *   - `new_environment`     — the file creates an environment, which the sync does not.
 *   - `environment_changes` — the file changes an environment itself (stage, placement, lifecycle).
 *   - `addon_changes`       — the file enables or changes an add-on, which the sync does not write yet.
 *   - `write_refused`       — a component write was refused (a field, a cloud account, a missing name).
 *   - `no_actor`            — the installation's installer can no longer act on this project.
 */
export const SYNC_FAILURES = [
	"design_failed",
	"design_refused",
	"new_environment",
	"environment_changes",
	"addon_changes",
	"write_refused",
	"no_actor",
] as const;

/** One of {@link SYNC_FAILURES}. */
export type SyncFailure = (typeof SYNC_FAILURES)[number];

/**
 * Why the first sync of a ui → git switch (#8485) did not flip the project to git. Closed; each is
 * stated in fixed words, and the project stays UI-managed in every case.
 *
 *   - `plans_change`    — the merged file plans a change against the project: the switch flips only
 *                         on a file that matches what Alethia holds (spec §4.3, the export round trip).
 *   - `design_failed`   — the merged file could not be read or planned.
 *   - `design_refused`  — the merged file plans with problems.
 *   - `new_environment` — the merged file declares an environment the project does not have.
 *   - `no_actor`        — the installation's installer can no longer edit this project.
 */
export const SWITCH_REFUSALS = ["plans_change", "design_failed", "design_refused", "new_environment", "no_actor"] as const;

/** One of {@link SWITCH_REFUSALS}. */
export type SwitchRefusal = (typeof SWITCH_REFUSALS)[number];

/**
 * Where one synced environment's deploy stands.
 *
 *   - `deploying`         — the merge was its approval; a DEPLOY of the reviewed plan is queued.
 *   - `planning`          — a plan of the synced design is running; an approval request follows it.
 *   - `awaiting_approval` — an approval request waits in the console.
 *   - `not_queued`        — neither could be queued (a quota, a gate); the console shows the environment.
 *
 * Once the fallback moves on (refresh.ts re-reads it from the jobs and the approval):
 *
 *   - `plan_failed`         — the plan of the synced design failed or was cancelled.
 *   - `rejected`            — a person rejected the approval request; nothing is deployed.
 *   - `approval_lapsed`     — the request expired or was superseded before anyone approved it.
 *   - `approved_not_queued` — approved in the console, but the deploy could not be queued.
 *   - `deploying_approved`  — approved in the console; the DEPLOY of the approved plan is queued.
 *   - `deployed`            — that environment's DEPLOY after the merge succeeded.
 *   - `deploy_failed`       — that DEPLOY failed or was cancelled.
 */
export const SYNC_ROUTES = [
	"deploying",
	"planning",
	"awaiting_approval",
	"not_queued",
	"plan_failed",
	"rejected",
	"approval_lapsed",
	"approved_not_queued",
	"deploying_approved",
	"deployed",
	"deploy_failed",
] as const;

/** One of {@link SYNC_ROUTES}. */
export type SyncRoute = (typeof SYNC_ROUTES)[number];

const environmentLine = z
	.object({
		name: z.string(),
		route: z.enum(SYNC_ROUTES),
		blockers: z.array(z.enum(MERGE_APPROVAL_BLOCKERS)).optional(),
	})
	.strict();

/** One environment's line on the sync check. */
export type SyncEnvironmentLine = z.infer<typeof environmentLine>;

/** The allow-listed input of the sync check (strict); also what the sync records on its job. */
export const syncCheckInput = z.discriminatedUnion("outcome", [
	z.object({ outcome: z.literal("syncing") }).strict(),
	z.object({ outcome: z.literal("file_removed") }).strict(),
	z.object({ outcome: z.literal("no_change") }).strict(),
	z.object({ outcome: z.literal("superseded") }).strict(),
	z.object({ outcome: z.literal("failed"), reason: z.enum(SYNC_FAILURES) }).strict(),
	z.object({ outcome: z.literal("synced"), environments: z.array(environmentLine) }).strict(),
	z.object({ outcome: z.literal("switched") }).strict(),
	z.object({ outcome: z.literal("switch_refused"), reason: z.enum(SWITCH_REFUSALS) }).strict(),
]);

/** What the sync check is asked to say. */
export type SyncCheckInput = z.infer<typeof syncCheckInput>;

/** The rendered check: its conclusion (null while in progress), title and Markdown summary. */
export interface SyncCheckOutput {
	conclusion: GitCheckConclusion | null;
	title: string;
	summary: string;
}

/** The fixed sentence of each {@link SyncFailure}. */
export const FAILURE_TEXT: Record<SyncFailure, string> = {
	design_failed: "The merged design file could not be read or planned.",
	design_refused: "The merged design file has problems and cannot be applied as written.",
	new_environment: "The merged file creates an environment. Create it in the console; the sync does not.",
	environment_changes: "The merged file changes an environment itself. Make that change in the console.",
	addon_changes: "The merged file enables or changes an add-on, which the sync does not write yet.",
	write_refused: "A component in the merged file could not be written as declared.",
	no_actor: "The person who installed the Alethia app can no longer act on this project.",
};

/** The fixed sentence of each {@link SwitchRefusal}. */
export const SWITCH_REFUSAL_TEXT: Record<SwitchRefusal, string> = {
	plans_change:
		"The merged file plans a change against the project, so the project was not switched. It switches only when the file matches the design Alethia holds.",
	design_failed: "The merged design file could not be read or planned, so the project was not switched.",
	design_refused: "The merged design file has problems, so the project was not switched.",
	new_environment: "The merged file declares an environment the project does not have, so the project was not switched.",
	no_actor: "The person who installed the Alethia app can no longer edit this project, so it was not switched.",
};

/** The fixed words of each merge-approval blocker. */
export const BLOCKER_TEXT: Record<(typeof MERGE_APPROVAL_BLOCKERS)[number], string> = {
	no_reviewed_plan: "no reviewed plan at the merged head",
	check_not_passed: "the plan check did not pass",
	no_digest: "the plan has no digest",
	verify_failed: "verification failed",
	file_changed: "the merged file is not the planned one",
	design_moved: "the design changed after the plan",
	plan_expired: "the plan is older than the approval window",
	branch_not_protected: "the branch is not confirmed protected",
	merger_is_bot: "merged by a bot",
	merger_not_linked: "the merger has no linked Alethia account",
	merger_cannot_deploy: "the merger may not deploy this project",
	merger_cannot_approve: "this organization's policy does not let the merger approve it",
	deploy_refused: "the reviewed plan could not be deployed as synced",
};

/** The fixed words of each route. */
export const ROUTE_TEXT: Record<SyncRoute, string> = {
	deploying: "deploying the reviewed plan (the merge was the approval)",
	planning: "planning the synced design; an approval request follows",
	awaiting_approval: "awaiting approval in the console",
	not_queued: "not queued; see the environment in the console",
	plan_failed: "the plan of the synced design did not succeed; plan again from the console",
	rejected: "the approval request was rejected; nothing was deployed",
	approval_lapsed: "the approval request expired or was superseded; nothing was deployed",
	approved_not_queued: "approved, but the deploy could not be queued; see the environment in the console",
	deploying_approved: "deploying the approved plan (approved in the console)",
	deployed: "deployed",
	deploy_failed: "the deploy failed; see the environment in the console",
};

/** The routes on which the environment's deploy is queued or done. */
const DEPLOY_ROUTES: ReadonlySet<SyncRoute> = new Set(["deploying", "deploying_approved", "deployed"]);

/** The routes still waiting on a plan or a person. */
const WAITING_ROUTES: ReadonlySet<SyncRoute> = new Set(["planning", "awaiting_approval"]);

/** The conclusion and title of a `synced` check over its environments' routes. */
function syncedHeadline(routes: readonly SyncRoute[]): { conclusion: GitCheckConclusion; title: string } {
	if (routes.some((r) => r === "deploy_failed")) return { conclusion: "failure", title: "Synced; a deploy failed" };
	if (routes.every((r) => r === "deployed")) return { conclusion: "success", title: "Synced and deployed" };
	if (routes.every((r) => DEPLOY_ROUTES.has(r))) return { conclusion: "success", title: "Synced and deploying" };
	if (routes.some((r) => WAITING_ROUTES.has(r))) return { conclusion: "neutral", title: "Synced; deploy awaits approval" };
	return { conclusion: "neutral", title: "Synced; not deployed everywhere" };
}

/** Renders the check for `input`, which is parsed strictly first: an unknown key is refused. */
export function renderSyncCheck(input: SyncCheckInput): SyncCheckOutput {
	const parsed = syncCheckInput.parse(input);
	switch (parsed.outcome) {
		case "syncing":
			return { conclusion: null, title: "Syncing the merged design", summary: "The merged `alethia.yaml` is being planned against the project." };
		case "file_removed":
			return {
				conclusion: "neutral",
				title: "The merge removed the design file",
				summary: "Nothing was synced and nothing was removed. Removing a component is a console action.",
			};
		case "no_change":
			return { conclusion: "success", title: "Synced: no change", summary: "The merged design matches the project. Nothing to apply." };
		case "superseded":
			return { conclusion: "neutral", title: "Superseded by a later merge", summary: "A later merge was synced first; this one was not applied." };
		case "failed":
			return { conclusion: "failure", title: "The merged design was not synced", summary: `${FAILURE_TEXT[parsed.reason]} The project was not changed.` };
		case "switched":
			return {
				conclusion: "success",
				title: "Managed in git from this commit",
				summary: "The merged file matches the project, so the project is now managed from it. Change the design with a pull request.",
			};
		case "switch_refused":
			return {
				conclusion: "neutral",
				title: "Not switched to git",
				summary: `${SWITCH_REFUSAL_TEXT[parsed.reason]} It is still managed in the console.`,
			};
		case "synced": {
			const lines = parsed.environments.map((e) => {
				const blockers = e.blockers && e.blockers.length > 0 ? ` (${e.blockers.map((b) => BLOCKER_TEXT[b]).join("; ")})` : "";
				return `- **${safeName(e.name)}**: ${ROUTE_TEXT[e.route]}${blockers}`;
			});
			const { conclusion, title } = syncedHeadline(parsed.environments.map((e) => e.route));
			return {
				conclusion,
				title,
				summary: ["The merged design was written to the project.", "", ...lines].join("\n"),
			};
		}
	}
}
