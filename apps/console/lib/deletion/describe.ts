// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// HOW A BLOCKER IS SAID (CON-L14, #6927). The console's delete dialog, the CLI's `delete_blocked`
// answer and MCP's `list_delete_blockers` all show the same blocker list (./list.ts), and they say
// the same thing about each row: what it holds ("2 resources", "A job is running on it") and why it
// blocks. The sentences live here, once, so the dialog and the agent surfaces cannot drift apart.
// The CLI prints the text the server sends; it holds no copy of its own.
//
// Pure: no I/O, no React. The dialog (components/deletion/delete-blockers.tsx) imports the two
// sentence functions; the CLI routes and the MCP tool send `blockerWire` of each blocker.

import type { BlockerResolution, DeleteBlocker, DeleteBlockedError } from "./blockers";

/** `n resources`, singular for one. */
function resourcesLabel(n: number): string {
	return n === 1 ? "1 resource" : `${n} resources`;
}

/** The line under a blocker's name: its status and what its state holds. */
export function blockerFacts(b: DeleteBlocker): string {
	if (b.kind === "runner") {
		return b.resources === null ? "Runner deployed by Alethia" : `Runner deployed by Alethia · ${resourcesLabel(b.resources)}`;
	}
	if (b.resolve.includes("wait")) return "A job is running on it";
	if (b.resources === null) return "Its state could not be counted";
	return b.status === "ACTIVE" ? resourcesLabel(b.resources) : `${resourcesLabel(b.resources)} in state`;
}

/** Why a blocker blocks, in the canvas's words. */
export function blockerReason(b: DeleteBlocker): string {
	if (b.kind === "runner") {
		return "Alethia deployed this runner and holds its state. Destroy it from Runners, or release it.";
	}
	if (b.resolve.includes("wait")) {
		return "It cannot be released or destroyed until the job finishes. Wait for it, or cancel it from the job.";
	}
	switch (b.status) {
		case "ACTIVE":
			return "This environment is running in your cloud. Deleting would leave it there with nothing in Alethia that names it.";
		case "FAILED":
			return "The last job failed after creating resources, so something is probably still running. If a destroy keeps failing, release it and clean up in your cloud.";
		default:
			return "A plan set it back to draft, but its state still lists running resources.";
	}
}

/**
 * One blocker as the surfaces outside the console carry it: snake_case, ids rather than slugs, and
 * the dialog's two sentences already rendered. A runner has no project, environment or status, so
 * those are null for it; an environment has no runner id.
 */
interface DeleteBlockerWire {
	kind: DeleteBlocker["kind"];
	/** `project/environment` for an environment, the runner's name for a runner. */
	ref: string;
	project_id: string | null;
	project_name: string | null;
	environment_id: string | null;
	environment_name: string | null;
	runner_id: string | null;
	status: string | null;
	/** Managed resource instances in its state, or null when that number is not known. */
	resources: number | null;
	resolve: BlockerResolution[];
	/** {@link blockerFacts}: what it holds. */
	facts: string;
	/** {@link blockerReason}: why it blocks and what to do. */
	reason: string;
}

/** `b` as the CLI and MCP carry it. */
export function blockerWire(b: DeleteBlocker): DeleteBlockerWire {
	const shared = { ref: b.ref, resources: b.resources, resolve: [...b.resolve], facts: blockerFacts(b), reason: blockerReason(b) };
	if (b.kind === "runner") {
		return {
			kind: "runner",
			...shared,
			project_id: null,
			project_name: null,
			environment_id: null,
			environment_name: null,
			runner_id: b.runnerId,
			status: null,
		};
	}
	return {
		kind: "environment",
		...shared,
		project_id: b.projectId,
		project_name: b.projectName,
		environment_id: b.environmentId,
		environment_name: b.environmentName,
		runner_id: null,
		status: b.status,
	};
}

/**
 * The 409 body a CLI route answers a blocked delete with: the one-sentence refusal, the
 * `delete_blocked` code the CLI exits 7 on, and every blocker. The CLI prints the list from it.
 */
export function deleteBlockedBody(err: DeleteBlockedError): {
	error: string;
	code: DeleteBlockedError["code"];
	blockers: DeleteBlockerWire[];
} {
	return { error: err.message, code: err.code, blockers: err.blockers.map(blockerWire) };
}
