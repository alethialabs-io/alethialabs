// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE BLOCKER LIST (CON-L14, #6927). Every delete of a project, an environment, an organization
// and a cloud account asks this function what blocks it: the console dialog before the person types
// the name, the CLI before it answers `delete_blocked`, MCP's `list_delete_blockers`, and each delete
// action again on confirm as the server's backstop. One function, so the four cannot disagree.
//
// AUTHORIZATION IS THE CALLER'S. This reads; it decides nothing about who may read. Each caller
// authorizes the target first and passes a client of the right reach: an owner-scoped transaction
// (RLS) for a project or an environment, and the service client for an organization or a cloud
// account, whose blockers may sit in another member's projects. Every query below is ALSO keyed on
// the target's own ids — the org, the project, the identity — so a service client never reads past
// the target it was handed.

import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { jobs, projectEnvironments, projectFabrics, projects, runners } from "@/lib/db/schema";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { projectStateKey, runnerStateKey } from "@/lib/storage/tofu-state";
import {
	classifyEnvironment,
	classifyRunner,
	type DeleteBlocker,
	DeleteBlockedError,
	type EnvironmentBlocker,
	needsStateRead,
	type RunnerBlocker,
	type StateResources,
} from "./blockers";
import { stateResources } from "./state-resources";

/** The thing being deleted. Each kind is keyed on its own ids, never on the caller's ambient scope. */
export type DeleteTarget =
	| { kind: "project"; projectId: string }
	| { kind: "environment"; projectId: string; environmentId: string }
	| { kind: "organization"; orgId: string }
	| { kind: "cloud_account"; orgId: string; cloudIdentityId: string };

/** The narrowest client this reads through — a transaction or the service client. */
export type BlockerDb = Pick<Db, "select" | "selectDistinct">;

/** Reads a state object's resources. A parameter so a test can answer without storage. */
export type StateReader = (stateKey: string) => Promise<StateResources>;

/** How many state objects are read at once, so an organization of hundreds does not open hundreds. */
const STATE_READS_AT_ONCE = 8;

/** One environment row, joined to what deciding and naming it needs. */
interface EnvironmentRow {
	projectId: string;
	projectName: string;
	projectSlug: string | null;
	environmentId: string;
	environmentName: string;
	status: ProjectStatus;
	placementMode: string;
	projectCloudIdentityId: string | null;
	fabricCloudIdentityId: string | null;
}

/** Maps `items` through `fn`, at most `limit` at a time, keeping their order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

/** The environments under `where`, with their project's name and both candidate cloud accounts. */
async function environmentRows(db: BlockerDb, where: SQL | undefined): Promise<EnvironmentRow[]> {
	const rows = await db
		.select({
			projectId: projects.id,
			projectName: projects.project_name,
			projectSlug: projects.slug,
			environmentId: projectEnvironments.id,
			environmentName: projectEnvironments.name,
			status: projectEnvironments.status,
			placementMode: projectEnvironments.placement_mode,
			projectCloudIdentityId: projects.cloud_identity_id,
			fabricCloudIdentityId: projectFabrics.cloud_identity_id,
		})
		.from(projectEnvironments)
		.innerJoin(projects, eq(projects.id, projectEnvironments.project_id))
		.leftJoin(projectFabrics, eq(projectFabrics.id, projectEnvironments.fabric_id))
		.where(where);
	return rows;
}

/** The filter that selects a target's environments. */
function environmentScope(target: DeleteTarget): SQL | undefined {
	switch (target.kind) {
		case "environment":
			return and(
				eq(projectEnvironments.project_id, target.projectId),
				eq(projectEnvironments.id, target.environmentId),
			);
		case "project":
			return eq(projectEnvironments.project_id, target.projectId);
		case "organization":
			// Keyed on the PROJECT's org, the one every insert sets (the projects_set_org_id trigger).
			return eq(projects.org_id, target.orgId);
		case "cloud_account":
			// The account an environment's resources live in: its Fabric's when the Fabric names one,
			// else the project's (a Fabric with no account inherits the project's — project-fabrics.ts).
			return and(
				eq(projects.org_id, target.orgId),
				or(
					eq(projectFabrics.cloud_identity_id, target.cloudIdentityId),
					and(isNull(projectFabrics.cloud_identity_id), eq(projects.cloud_identity_id, target.cloudIdentityId)),
				),
			);
		default: {
			const unhandled: never = target;
			return unhandled;
		}
	}
}

/** The runners Alethia deployed that a target's delete must consider. Projects and environments have none. */
async function deployedRunners(
	db: BlockerDb,
	target: DeleteTarget,
): Promise<{ id: string; name: string; cloudIdentityId: string | null }[]> {
	if (target.kind !== "organization" && target.kind !== "cloud_account") return [];
	const scope =
		target.kind === "organization"
			? eq(runners.org_id, target.orgId)
			: and(eq(runners.org_id, target.orgId), eq(runners.cloud_identity_id, target.cloudIdentityId));
	const rows = await db
		.select({ id: runners.id, name: runners.name, cloudIdentityId: runners.cloud_identity_id })
		.from(runners)
		.where(and(scope, eq(runners.provisioning, "deployed")));
	return rows;
}

/** The job types that WRITE an environment's state. A plan reads it and writes nothing. */
const STATE_WRITING_JOB_TYPES = ["DEPLOY", "DESTROY"] as const;

/**
 * Which of `environmentIds` ever had a state-writing job (a DEPLOY or a DESTROY, whatever its
 * outcome). An environment that never had one cannot hold anything in its cloud — a draft never
 * applied, a FAILED first plan — so its state is not read at all: nothing was ever written there.
 */
async function everWroteState(db: BlockerDb, environmentIds: readonly string[]): Promise<ReadonlySet<string>> {
	if (environmentIds.length === 0) return new Set();
	const rows = await db
		.selectDistinct({ environmentId: jobs.environment_id })
		.from(jobs)
		.where(and(inArray(jobs.environment_id, [...environmentIds]), inArray(jobs.job_type, [...STATE_WRITING_JOB_TYPES])));
	return new Set(rows.flatMap((r) => (r.environmentId ? [r.environmentId] : [])));
}

/**
 * The state an environment's decision reads: none when its status decides, the Fabric's marker for a
 * shared placement, zero when no job ever wrote its state, and its own object otherwise.
 */
async function environmentState(row: EnvironmentRow, wrote: ReadonlySet<string>, read: StateReader): Promise<StateResources> {
	if (!needsStateRead(row.status)) return { kind: "not_read" };
	if (row.placementMode !== "dedicated") return { kind: "shared" };
	if (!wrote.has(row.environmentId)) return { kind: "count", count: 0 };
	return read(projectStateKey(row.projectId, row.environmentId));
}

/** Orders blockers the same way every time: environments by project then name, then runners by name. */
function byRef(a: DeleteBlocker, b: DeleteBlocker): number {
	if (a.kind !== b.kind) return a.kind === "environment" ? -1 : 1;
	return a.ref.localeCompare(b.ref);
}

/**
 * Everything that blocks deleting `target`, in a stable order. Empty means the delete may proceed.
 *
 * `read` is the state reader — storage by default; a test passes its own.
 */
export async function listDeleteBlockers(
	db: BlockerDb,
	target: DeleteTarget,
	read: StateReader = stateResources,
): Promise<DeleteBlocker[]> {
	const [envRows, runnerRows] = await Promise.all([
		environmentRows(db, environmentScope(target)),
		deployedRunners(db, target),
	]);

	const wrote = await everWroteState(
		db,
		envRows.filter((r) => needsStateRead(r.status) && r.placementMode === "dedicated").map((r) => r.environmentId),
	);
	const envStates = await mapLimited(envRows, STATE_READS_AT_ONCE, (row) => environmentState(row, wrote, read));
	const environmentBlockers: EnvironmentBlocker[] = [];
	envRows.forEach((row, i) => {
		const verdict = classifyEnvironment(row.status, envStates[i]);
		if (!verdict) return;
		environmentBlockers.push({
			kind: "environment",
			ref: `${row.projectName}/${row.environmentName}`,
			projectId: row.projectId,
			projectName: row.projectName,
			projectSlug: row.projectSlug,
			environmentId: row.environmentId,
			environmentName: row.environmentName,
			status: row.status,
			resources: verdict.resources,
			cloudIdentityId: row.fabricCloudIdentityId ?? row.projectCloudIdentityId,
			resolve: verdict.resolve,
		});
	});

	const runnerStates = await mapLimited(runnerRows, STATE_READS_AT_ONCE, (r) => read(runnerStateKey(r.id)));
	const runnerBlockers: RunnerBlocker[] = [];
	runnerRows.forEach((r, i) => {
		const verdict = classifyRunner(runnerStates[i]);
		if (!verdict) return;
		runnerBlockers.push({
			kind: "runner",
			ref: r.name,
			runnerId: r.id,
			runnerName: r.name,
			resources: verdict.resources,
			cloudIdentityId: r.cloudIdentityId,
			resolve: verdict.resolve,
		});
	});

	return [...environmentBlockers, ...runnerBlockers].sort(byRef);
}

/**
 * The server's backstop: throws {@link DeleteBlockedError} when anything blocks deleting `target`.
 * Every delete calls it on confirm, however the request arrived — the dialog's list is a courtesy,
 * this is the rule.
 */
export async function assertNothingBlocks(
	db: BlockerDb,
	target: DeleteTarget,
	read: StateReader = stateResources,
): Promise<void> {
	const blockers = await listDeleteBlockers(db, target, read);
	if (blockers.length > 0) throw new DeleteBlockedError(target.kind, blockers);
}
