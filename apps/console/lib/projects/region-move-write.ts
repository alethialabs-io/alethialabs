// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The write half of a region move (lib/projects/region-move.ts states the rules): reads what the
// rule needs inside the design write's transaction, refuses a move that would strand resources, and
// writes the region where it belongs. Called by `updateProjectDesign` only, which is the one design
// write the board, the CLI's design route and MCP's apply_design_patch share.

import "server-only";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { readEnvFootprint, type EnvFootprint } from "@/lib/db/env-status";
import { cloudIdentities, jobs, projectEnvironments, projectFabrics, projects } from "@/lib/db/schema";
import {
	GUEST_MOVE_REFUSAL,
	pendingRegionMove,
	planRegionWrite,
	type RegionMove,
	RegionMoveRefusedError,
	regionMoveRefusal,
	widestFootprint,
} from "./region-move";

/** The slice of a transaction or the service database this module reads through. */
type ReadDb = Pick<Db, "select">;

/** The provider of cloud identity `id`, or null when there is none or it is not visible. */
async function identityProvider(db: ReadDb, id: string | null | undefined): Promise<string | null> {
	if (!id) return null;
	const [row] = await db
		.select({ provider: cloudIdentities.provider })
		.from(cloudIdentities)
		.where(eq(cloudIdentities.id, id))
		.limit(1);
	return row?.provider ?? null;
}

/**
 * Moves environment `environmentId` of project `projectId` to region `next` when that is a change,
 * and answers the move (for the audit row), or null when the region is unchanged.
 *
 * The environment moves with the guests placed on its Fabric (they run on its cluster), and the
 * Fabric records the region. Throws {@link RegionMoveRefusedError} before writing anything when the
 * environment is itself a guest, or when any environment that moves may hold resources on a cloud
 * whose plan cannot see the old region (`regionMoveRefusal`). The cloud asked is the identity the
 * design writes, else the one the project stores.
 */
export async function applyRegionMove(
	tx: Tx,
	input: { projectId: string; environmentId: string; next: string; identityId: string | null | undefined },
): Promise<RegionMove | null> {
	const [row] = await tx
		.select({
			projectRegion: projects.region,
			projectIdentity: projects.cloud_identity_id,
			environmentRegion: projectEnvironments.region,
			isDefault: projectEnvironments.is_default,
			fabricId: projectEnvironments.fabric_id,
			placement: projectEnvironments.placement_mode,
		})
		.from(projectEnvironments)
		.innerJoin(projects, eq(projects.id, projectEnvironments.project_id))
		.where(and(eq(projectEnvironments.id, input.environmentId), eq(projectEnvironments.project_id, input.projectId)))
		.limit(1);
	if (!row) return null;
	const plan = planRegionWrite({
		isDefault: row.isDefault,
		environmentRegion: row.environmentRegion,
		projectRegion: row.projectRegion,
		next: input.next,
	});
	if (!plan) return null;
	const from = row.environmentRegion ?? row.projectRegion;
	if (row.placement !== "dedicated" && row.fabricId !== null) throw new RegionMoveRefusedError(GUEST_MOVE_REFUSAL);

	// Everything on the environment's Fabric moves with it; with no Fabric linked yet, only itself.
	const moving = row.fabricId
		? and(eq(projectEnvironments.project_id, input.projectId), eq(projectEnvironments.fabric_id, row.fabricId))
		: eq(projectEnvironments.id, input.environmentId);
	const group = await tx.select({ id: projectEnvironments.id }).from(projectEnvironments).where(moving);
	const footprints: EnvFootprint[] = [];
	for (const env of group) footprints.push(await readEnvFootprint(tx, env.id));
	const provider = await identityProvider(tx, input.identityId ?? row.projectIdentity);
	const refusal = regionMoveRefusal({ provider, footprint: widestFootprint(footprints), from, to: input.next });
	if (refusal) throw new RegionMoveRefusedError(refusal);

	if (plan.pinInheritingOthersTo !== null) {
		await tx
			.update(projectEnvironments)
			.set({ region: plan.pinInheritingOthersTo })
			.where(and(eq(projectEnvironments.project_id, input.projectId), isNull(projectEnvironments.region)));
	}
	if (plan.projectRegion !== null) {
		await tx.update(projects).set({ region: plan.projectRegion }).where(eq(projects.id, input.projectId));
	}
	await tx.update(projectEnvironments).set({ region: input.next }).where(moving);
	if (row.fabricId) {
		await tx.update(projectFabrics).set({ region: input.next }).where(eq(projectFabrics.id, row.fabricId));
	}
	return { from, to: input.next };
}

// The snapshot key the region of a job is frozen under (buildConfigSnapshot writes `region`).
const SNAPSHOT_REGION = sql<string | null>`${jobs.config_snapshot}->>'region'`;

/**
 * The region environment `environmentId`'s resources are in: the frozen region of its latest DEPLOY
 * that succeeded or began applying (`apply_started_at`, or a cancel that set `orphan_risk`). Null
 * when it has none.
 */
async function readDeployedRegion(db: ReadDb, environmentId: string): Promise<string | null> {
	const [row] = await db
		.select({ region: SNAPSHOT_REGION })
		.from(jobs)
		.where(
			and(
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "DEPLOY"),
				sql`(${jobs.status} = 'SUCCESS'
				     or ${jobs.execution_metadata}->>'apply_started_at' is not null
				     or ${jobs.execution_metadata}->>'orphan_risk' = 'true')`,
			),
		)
		.orderBy(desc(jobs.created_at), desc(jobs.id))
		.limit(1);
	return row?.region ?? null;
}

/**
 * The move the review must warn about for environment `environmentId` (see `pendingRegionMove`):
 * where its resources are against where its saved design puts it. Null when nothing is applied or
 * the regions agree.
 */
export async function readPendingRegionMove(
	db: ReadDb,
	environmentId: string,
	footprint?: EnvFootprint,
): Promise<RegionMove | null> {
	const [row] = await db
		.select({ environmentRegion: projectEnvironments.region, projectRegion: projects.region })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projects.id, projectEnvironments.project_id))
		.where(eq(projectEnvironments.id, environmentId))
		.limit(1);
	if (!row) return null;
	return pendingRegionMove({
		footprint: footprint ?? (await readEnvFootprint(db, environmentId)),
		deployedRegion: await readDeployedRegion(db, environmentId),
		designRegion: row.environmentRegion ?? row.projectRegion,
	});
}
