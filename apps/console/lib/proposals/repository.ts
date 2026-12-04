// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The proposal server's database reads and writes, each on a transaction the caller opened under
// the actor's row security (`withActorScope`). Kept apart from lib/proposals/server.ts so that the
// rules — when to infer, what to materialise, what a decision may change — are tested against an
// in-memory copy of these functions, and these stay one query each.

import "server-only";
import { and, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { type DesignProposal, designProposals, jobs, type NewDesignProposal, projects } from "@/lib/db/schema";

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
