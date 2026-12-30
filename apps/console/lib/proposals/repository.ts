// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The proposal server's database reads and writes, each on a transaction the caller opened under
// the actor's row security (`withActorScope`). Kept apart from lib/proposals/server.ts so that the
// rules — when to infer, what to materialise, what a decision may change — are tested against an
// in-memory copy of these functions, and these stay one query each.

import "server-only";
import { and, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { getServiceDb, type Tx } from "@/lib/db";
import { withoutCredentials } from "@/lib/cloud-providers/credential-knobs";
import {
	type DesignProposal,
	designProposals,
	jobs,
	member,
	type NewDesignProposal,
	projectChanges,
	projectEnvironments,
	projects,
	user,
} from "@/lib/db/schema";
import type { ProposalChange } from "./contract";
import type { StagedComponent } from "./stage";

/** One scan job as a proposal reads it: whether it finished, and what the runner wrote. */
export type ScanJobRow = Pick<typeof jobs.$inferSelect, "id" | "status" | "execution_metadata" | "config_snapshot">;

/**
 * Takes a transaction-scoped advisory lock on `key`. Every replica that would infer or write the
 * proposal named by `key` takes it first, so one of them does the work and the others read its
 * result. Released when the transaction ends.
 */
export async function lockProposalKey(tx: Tx, key: string): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
}

/** The ANALYZE_REPO jobs among `jobIds` that `visible` lets the reader see. */
export async function loadScanJobs(tx: Tx, jobIds: readonly string[], visible: SQL): Promise<ScanJobRow[]> {
	if (jobIds.length === 0) return [];
	return tx
		.select({
			id: jobs.id,
			status: jobs.status,
			execution_metadata: jobs.execution_metadata,
			config_snapshot: jobs.config_snapshot,
		})
		.from(jobs)
		.where(and(inArray(jobs.id, [...jobIds]), eq(jobs.job_type, "ANALYZE_REPO"), visible));
}

/**
 * The scans among `jobIds` that `userId` did not start, with the repository each read: the ones the
 * person may use only through the organization's GitHub App (lib/proposals/scan-access.ts).
 */
export async function loadScansStartedByOthers(
	tx: Tx,
	jobIds: readonly string[],
	userId: string,
): Promise<{ id: string; repoUrl: string }[]> {
	if (jobIds.length === 0) return [];
	const rows = await tx
		.select({ id: jobs.id, config_snapshot: jobs.config_snapshot })
		.from(jobs)
		.where(and(inArray(jobs.id, [...jobIds]), ne(jobs.user_id, userId)));
	return rows.map((r) => ({ id: r.id, repoUrl: typeof r.config_snapshot?.repo_url === "string" ? r.config_snapshot.repo_url : "" }));
}

/**
 * The unattached scan proposal one person made from exactly this set of jobs (`jobIds` sorted), or
 * null. A closed one does not count: it was set aside.
 */
export async function findScanProposal(
	tx: Tx,
	who: { orgId: string; userId: string },
	jobIds: readonly string[],
): Promise<DesignProposal | null> {
	const [row] = await tx
		.select()
		.from(designProposals)
		.where(
			and(
				eq(designProposals.org_id, who.orgId),
				eq(designProposals.created_by, who.userId),
				isNull(designProposals.project_id),
				ne(designProposals.status, "closed"),
				sql`${designProposals.scan_job_ids} = ${sql.param([...jobIds])}::uuid[]`,
			),
		)
		.limit(1);
	return row ?? null;
}

/** One proposal by id, or null. Row security limits it to the actor's tenant. */
export async function findProposal(tx: Tx, id: string): Promise<DesignProposal | null> {
	const [row] = await tx.select().from(designProposals).where(eq(designProposals.id, id)).limit(1);
	return row ?? null;
}

/** The proposal attached to `projectId` and still open on it (there is at most one), or null. */
export async function findOpenProjectProposal(tx: Tx, projectId: string): Promise<DesignProposal | null> {
	const [row] = await tx
		.select()
		.from(designProposals)
		.where(and(eq(designProposals.project_id, projectId), ne(designProposals.status, "closed")))
		.limit(1);
	return row ?? null;
}

/**
 * Deletes the unattached described proposals (origin `agent`) `userId` made in `orgId`, so a new
 * Fill in replaces the last one and a person holds at most one. Returns how many went.
 */
export async function deleteUnattachedDescribed(tx: Tx, orgId: string, userId: string): Promise<number> {
	const gone = await tx
		.delete(designProposals)
		.where(
			and(
				eq(designProposals.org_id, orgId),
				eq(designProposals.created_by, userId),
				eq(designProposals.origin, "agent"),
				isNull(designProposals.project_id),
			),
		)
		.returning({ id: designProposals.id });
	return gone.length;
}

/** Inserts a proposal and returns it. */
export async function insertProposal(tx: Tx, row: NewDesignProposal): Promise<DesignProposal> {
	const [inserted] = await tx.insert(designProposals).values(row).returning();
	if (!inserted) throw new Error("design_proposals insert returned no row");
	return inserted;
}

/** The columns a proposal write may change. */
export type ProposalPatch = Partial<
	Pick<
		NewDesignProposal,
		| "status"
		| "sources"
		| "inferred_stacks"
		| "evidence"
		| "changeset"
		| "failure"
		| "revision"
		| "model"
		| "input_tokens"
		| "output_tokens"
		| "cached_input_tokens"
	>
>;

/** Writes `patch` to one proposal and returns the row as it now is. */
export async function updateProposal(tx: Tx, id: string, patch: ProposalPatch): Promise<DesignProposal> {
	const [row] = await tx
		.update(designProposals)
		.set({ ...patch, updated_at: new Date() })
		.where(eq(designProposals.id, id))
		.returning();
	if (!row) throw new Error(`design proposal ${id} disappeared during an update`);
	return row;
}

/**
 * Attaches an unattached proposal to `projectId` and returns it, or null when it is attached already
 * (to this project or another): a proposal is attached once, and never moved.
 */
export async function attachProposalToProject(tx: Tx, id: string, projectId: string): Promise<DesignProposal | null> {
	const [row] = await tx
		.update(designProposals)
		.set({ project_id: projectId, updated_at: new Date() })
		.where(and(eq(designProposals.id, id), isNull(designProposals.project_id)))
		.returning();
	return row ?? null;
}

/** Where a project says it runs: its cloud account (null when none is bound) and region; null for no such project. */
export async function loadProjectPlacement(
	tx: Tx,
	projectId: string,
): Promise<{ cloud_identity_id: string | null; region: string } | null> {
	const [row] = await tx
		.select({ cloud_identity_id: projects.cloud_identity_id, region: projects.region })
		.from(projects)
		.where(eq(projects.id, projectId))
		.limit(1);
	return row ?? null;
}

/**
 * What decides whether a project still lands as a create's: who made it and when, and where it runs.
 * Null when the reader cannot see it.
 */
export async function loadProjectLanding(
	tx: Tx,
	projectId: string,
): Promise<{ user_id: string; created_at: Date; cloud_identity_id: string | null; region: string } | null> {
	const [row] = await tx
		.select({
			user_id: projects.user_id,
			created_at: projects.created_at,
			cloud_identity_id: projects.cloud_identity_id,
			region: projects.region,
		})
		.from(projects)
		.where(eq(projects.id, projectId))
		.limit(1);
	return row ?? null;
}

/** Every proposal ever attached to `projectId`, closed ones included. */
export async function findProjectProposals(tx: Tx, projectId: string): Promise<DesignProposal[]> {
	return tx.select().from(designProposals).where(eq(designProposals.project_id, projectId));
}

/**
 * The environment of `projectId` that staged decisions go to: `environmentId` when it is one of the
 * project's, the project's default when it is null. Null when there is no such environment.
 */
export async function stagingEnvironment(tx: Tx, projectId: string, environmentId: string | null): Promise<string | null> {
	const [row] = await tx
		.select({ id: projectEnvironments.id })
		.from(projectEnvironments)
		.where(
			and(
				eq(projectEnvironments.project_id, projectId),
				environmentId === null ? eq(projectEnvironments.is_default, true) : eq(projectEnvironments.id, environmentId),
			),
		)
		.limit(1);
	return row?.id ?? null;
}

/** Where one staged row lives: the project, the environment, and the component. */
export interface StagedTarget {
	projectId: string;
	environmentId: string;
	component: StagedComponent;
}

/** Deletes the rows staged for one component in one environment. */
export async function unstageComponent(tx: Tx, target: StagedTarget): Promise<void> {
	const { component } = target;
	await tx
		.delete(projectChanges)
		.where(
			and(
				eq(projectChanges.project_id, target.projectId),
				eq(projectChanges.environment_id, target.environmentId),
				eq(projectChanges.component_type, component.componentType),
				component.name === null ? undefined : sql`${projectChanges.payload} ->> ${component.nameField} = ${component.name}`,
			),
		);
}

/**
 * Stages one proposed change for `userId`, replacing whatever was staged for the same component: the
 * row the board's tray and the change pull request read. A credential in the payload's
 * `provider_config` is never written here, as `stageChanges` never writes one (#5565).
 */
export async function stageProposedChange(
	tx: Tx,
	target: StagedTarget & { userId: string; change: ProposalChange },
): Promise<void> {
	await unstageComponent(tx, target);
	const { change } = target;
	await tx.insert(projectChanges).values({
		project_id: target.projectId,
		environment_id: target.environmentId,
		user_id: target.userId,
		component_type: change.component_type,
		component_id: change.component_id ?? null,
		op: change.op,
		payload: withoutCredentials(change.component_type, change.payload),
	});
}

/** One staged row as the board's merge reads it (#8826). */
export interface StagedRow {
	id: string;
	environment_id: string | null;
	component_type: string;
	payload: Record<string, unknown> | null;
}

/** The rows staged in one environment of a project, or in all of its environments when `environmentId` is null. */
export async function loadStagedRows(tx: Tx, projectId: string, environmentId: string | null): Promise<StagedRow[]> {
	return tx
		.select({
			id: projectChanges.id,
			environment_id: projectChanges.environment_id,
			component_type: projectChanges.component_type,
			payload: projectChanges.payload,
		})
		.from(projectChanges)
		.where(
			and(
				eq(projectChanges.project_id, projectId),
				environmentId === null ? undefined : eq(projectChanges.environment_id, environmentId),
			),
		);
}

/** Deletes the staged rows `ids` of one project. */
export async function deleteStagedRows(tx: Tx, projectId: string, ids: readonly string[]): Promise<void> {
	if (ids.length === 0) return;
	await tx.delete(projectChanges).where(and(eq(projectChanges.project_id, projectId), inArray(projectChanges.id, [...ids])));
}

/**
 * The names of the people `userIds` who are members of `orgId`, by id: their name, else their email.
 * Read with the service role, joined to the membership so nobody outside the organization is named.
 */
export async function memberNames(orgId: string, userIds: readonly string[]): Promise<Map<string, string>> {
	if (userIds.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ id: user.id, name: user.name, email: user.email })
		.from(user)
		.innerJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgId)))
		.where(inArray(user.id, [...new Set(userIds)]));
	return new Map(rows.map((r) => [r.id, r.name || r.email]));
}
