// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT BLOCKS A DELETE (CON-L14, #6927; design signed off 2026-12-04).
//
// Deleting a project, an environment, an organization or a cloud account removes ROWS and runs no
// destroy, so anything Alethia still manages in the customer's cloud would keep running with nothing
// left in the console that names it. Every one of those deletes therefore opens on a list of what
// blocks it, and the list is THIS module's answer — the console dialog, the CLI (`delete_blocked`,
// exit 7) and MCP (`list_delete_blockers`) all read it from `listDeleteBlockers` (./list.ts), so they
// cannot disagree. The same answer is the server's backstop on confirm: a delete is refused while the
// list is not empty, however the request arrived.
//
// This file is the DECISION and has no I/O: given an environment's status, where it is placed and what
// its state object holds, is it a blocker, and how is it resolved? It replaces the status-only rule of
// the deleted lib/db/live-env-statuses.ts (#6752), which could not tell a FAILED first plan (nothing in the cloud)
// from a FAILED destroy that stopped part-way (something still running) — #6800 / PR #6989 measured
// that the status alone cannot. The STATE decides: zero resources, or no state object, is no blocker;
// one or more is a blocker that offers both destroy and release, so an environment whose destroy keeps
// failing is never stuck undeletable.

import type { ProjectStatus } from "@/lib/db/schema/enums";

/**
 * How a blocker is resolved. `destroy` queues a destroy through Alethia (for a FAILED environment the
 * console calls it "Retry destroy"); `release` stops Alethia managing it and destroys nothing; `wait`
 * means a job holds it right now and nothing can be done to it until that job finishes or is cancelled.
 */
export type BlockerResolution = "destroy" | "release" | "wait";

/**
 * What an environment's state object holds, as far as a delete is concerned.
 *
 * - `count` — the number of managed resource instances in it (0 when there is no object at all).
 * - `unreadable` — an object exists and could not be parsed. Never read as empty: an unreadable state
 *   must not let a delete strand whatever it tracks, so it blocks, with both resolutions offered.
 * - `shared` — the environment is a namespace or vcluster placement on a shared Fabric, whose ONE state
 *   object belongs to the Fabric and counts every tenant's resources together; its count says nothing
 *   about this environment alone.
 * - `not_read` — nobody asked, because the status alone decides (an in-flight job, a terminal status).
 */
export type StateResources =
	| { kind: "count"; count: number }
	| { kind: "unreadable" }
	| { kind: "shared" }
	| { kind: "not_read" };

/** Statuses under which a job holds the environment right now; only `wait` resolves them. */
export const IN_FLIGHT_ENV_STATUSES: ReadonlySet<ProjectStatus> = new Set<ProjectStatus>([
	"QUEUED",
	"PROVISIONING",
	"DESTROYING",
]);

/**
 * Statuses that hold nothing Alethia manages: torn down, or released to the customer. An environment
 * in one of them never blocks, and its state is not read.
 */
export const SETTLED_EMPTY_ENV_STATUSES: ReadonlySet<ProjectStatus> = new Set<ProjectStatus>([
	"DESTROYED",
	"RELEASED",
]);

/**
 * Whether deciding an environment in `status` needs its state object read. An in-flight or settled-
 * empty environment is decided by its status; every other one is decided, or annotated, by its state.
 */
export function needsStateRead(status: ProjectStatus): boolean {
	return !IN_FLIGHT_ENV_STATUSES.has(status) && !SETTLED_EMPTY_ENV_STATUSES.has(status);
}

/** The decision for one environment: how it is resolved, and the resource count shown beside it. */
export interface EnvironmentVerdict {
	resolve: BlockerResolution[];
	/** Managed resource instances in its state, or null when that number is not known for it. */
	resources: number | null;
}

/** The resolutions of a settled environment that holds, or may hold, resources. */
const DESTROY_OR_RELEASE: readonly BlockerResolution[] = ["destroy", "release"];

/** The resource count to show, or null when the state did not give one for this environment. */
function countOf(state: StateResources): number | null {
	return state.kind === "count" ? state.count : null;
}

/**
 * Whether an environment in `status`, whose state holds `state`, blocks a delete above it — and if so,
 * how it is resolved. `null` means it does not block.
 *
 * - QUEUED / PROVISIONING / DESTROYING → blocks; `wait` only (a runner holds the state lock, so
 *   neither a release nor a second destroy can run until it finishes).
 * - ACTIVE → blocks whatever the state says: it is running by its own account. Destroy or release.
 * - FAILED → blocks only while the state holds resources, or cannot be read, or is a shared Fabric's
 *   (which cannot answer for this environment alone). A FAILED first plan has an empty state and
 *   does not block.
 * - DRAFT → the same rule as FAILED, for a dedicated placement: until #9424 a successful PLAN moved a
 *   deployed environment back to DRAFT, and rows settled then still sit at DRAFT over a live cluster;
 *   their state is the only witness. (A plan now returns a deployed environment to ACTIVE,
 *   ENV_TRANSITIONS.planSuccessDeployed.) A shared-placement DRAFT does not block — the Fabric's state
 *   cannot say whether this tenant was ever deployed, and its namespace is reached through the
 *   Fabric's owner, which blocks in its own right.
 * - DESTROYED / RELEASED → never blocks.
 */
export function classifyEnvironment(status: ProjectStatus, state: StateResources): EnvironmentVerdict | null {
	if (SETTLED_EMPTY_ENV_STATUSES.has(status)) return null;
	if (IN_FLIGHT_ENV_STATUSES.has(status)) return { resolve: ["wait"], resources: null };
	if (status === "ACTIVE") return { resolve: [...DESTROY_OR_RELEASE], resources: countOf(state) };
	// FAILED or DRAFT: the state decides.
	switch (state.kind) {
		case "count":
			return state.count > 0 ? { resolve: [...DESTROY_OR_RELEASE], resources: state.count } : null;
		case "unreadable":
			return { resolve: [...DESTROY_OR_RELEASE], resources: null };
		case "shared":
			return status === "FAILED" ? { resolve: [...DESTROY_OR_RELEASE], resources: null } : null;
		case "not_read":
			// A caller that skipped the read for a status that needs one gets the safe answer.
			return { resolve: [...DESTROY_OR_RELEASE], resources: null };
		default: {
			const unhandled: never = state;
			return unhandled;
		}
	}
}

/** An environment that blocks a delete. */
export interface EnvironmentBlocker {
	kind: "environment";
	/** `project/environment`, the form the CLI and the typed release confirmation use. */
	ref: string;
	projectId: string;
	projectName: string;
	/** The project's URL slug, so a surface can link to where the blocker is resolved; null if it has none. */
	projectSlug: string | null;
	environmentId: string;
	environmentName: string;
	status: ProjectStatus;
	/** Managed resource instances in its state, or null when not known for it. */
	resources: number | null;
	/** The cloud account its resources live in: the Fabric's, else the project's. */
	cloudIdentityId: string | null;
	resolve: BlockerResolution[];
}

/**
 * A runner Alethia deployed into the customer's cloud (`provisioning = 'deployed'`) whose state still
 * holds resources. It blocks deleting its organization and disconnecting its cloud account: Alethia
 * holds its state, so after either it could no longer be destroyed from here.
 */
export interface RunnerBlocker {
	kind: "runner";
	ref: string;
	runnerId: string;
	runnerName: string;
	/** Managed resource instances in its state, or null when the state could not be read. */
	resources: number | null;
	cloudIdentityId: string | null;
	resolve: BlockerResolution[];
}

/** One thing that blocks a delete. */
export type DeleteBlocker = EnvironmentBlocker | RunnerBlocker;

/**
 * Whether a deployed runner whose state holds `state` blocks. A registered runner is the customer's
 * own and never reaches here; a deployed one blocks while its state holds resources or is unreadable.
 */
export function classifyRunner(state: StateResources): { resolve: BlockerResolution[]; resources: number | null } | null {
	switch (state.kind) {
		case "count":
			return state.count > 0 ? { resolve: [...DESTROY_OR_RELEASE], resources: state.count } : null;
		case "unreadable":
		case "shared":
		case "not_read":
			return { resolve: [...DESTROY_OR_RELEASE], resources: null };
		default: {
			const unhandled: never = state;
			return unhandled;
		}
	}
}

/** The kinds of delete that open on a blocker list. Account deletion is #7164's, rendered by the console. */
export type DeleteTargetKind = "project" | "environment" | "organization" | "cloud_account";

/** How many blockers a one-sentence refusal names before it counts the rest. */
export const BLOCKERS_NAMED = 5;

/** What each delete is called in a refusal sentence. */
const TARGET_NOUN: Record<DeleteTargetKind, string> = {
	project: "deleting this project",
	environment: "deleting this environment",
	organization: "deleting this organization",
	cloud_account: "disconnecting this cloud account",
};

/**
 * The backstop's one-sentence refusal, for a request that reached a delete while something blocked it
 * (the dialog and the CLI show the full list before that can happen). Names the first
 * {@link BLOCKERS_NAMED} by `ref` and counts the rest, so the sentence does not grow with the org.
 */
export function deleteBlockedMessage(kind: DeleteTargetKind, blockers: readonly DeleteBlocker[]): string {
	const named = blockers.slice(0, BLOCKERS_NAMED).map((b) => b.ref).join(", ");
	const rest = blockers.length - BLOCKERS_NAMED;
	const more = rest > 0 ? ` and ${rest} more` : "";
	const verb = blockers.length === 1 ? "blocks" : "block";
	const them = blockers.length === 1 ? "it" : "them";
	const waiting = blockers.some((b) => b.resolve.includes("wait")) ? " A running job has to finish first." : "";
	return `${named}${more} ${verb} ${TARGET_NOUN[kind]}. Destroy or release ${them} first.${waiting}`;
}

/** The machine-readable code every surface answers a blocked delete with (CLI exit 7, the conflict class). */
export const DELETE_BLOCKED_CODE = "delete_blocked";

/**
 * A delete reached the server while something still blocked it — the backstop under the dialog's
 * list. Typed so each edge can answer in its own shape (a `conflict` ActionRefusal in the console, a
 * 409 with the list in the CLI and MCP) without matching on the message text.
 */
export class DeleteBlockedError extends Error {
	readonly code = DELETE_BLOCKED_CODE;
	readonly kind: DeleteTargetKind;
	readonly blockers: readonly DeleteBlocker[];

	/** Builds the refusal for deleting a `kind` that `blockers` still block (never empty). */
	constructor(kind: DeleteTargetKind, blockers: readonly DeleteBlocker[]) {
		super(deleteBlockedMessage(kind, blockers));
		this.name = "DeleteBlockedError";
		this.kind = kind;
		this.blockers = blockers;
	}
}
