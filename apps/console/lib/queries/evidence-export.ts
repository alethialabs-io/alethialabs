// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The reads behind the Evidence export bundle (S10, lib/evidence/export-bundle.ts).
//
// VISIBILITY: the same as `evidence.page` — environments of projects of the addressed org that the
// reader may view, intersected with the org. An export never holds more than its author could see.
// RECEIPTS are read as stored text (`::text`), so the bundle carries the bytes the signature covers.

import "server-only";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import { EXPORT_LIMITS, type BundleException, type BundleScope } from "@/lib/evidence/export-bundle";

/** An environment in an export's scope. */
export interface ExportEnvironment {
	environmentId: string;
	projectName: string;
	environmentName: string;
	stage: string;
	cloud: string | null;
	region: string;
}

/** Visible projects of `orgId`, as a predicate. */
function visibleProject(orgId: string, projectIds: readonly string[]): SQL | undefined {
	return and(eq(projects.org_id, orgId), projectIds.length > 0 ? inArray(projects.id, [...projectIds]) : sql`false`);
}

/**
 * The environments an export of `scope` covers, at most one more than the limit (so the caller can
 * say "too many" without reading them all). `env` needs `environmentId`; `prod` is every production
 * environment; `all` every environment.
 */
export async function queryExportEnvironments(
	orgId: string,
	projectIds: readonly string[],
	scope: BundleScope,
	environmentId: string | null,
): Promise<ExportEnvironment[]> {
	const where = and(
		visibleProject(orgId, projectIds),
		scope === "env" ? eq(projectEnvironments.id, environmentId ?? "00000000-0000-0000-0000-000000000000") : undefined,
		scope === "prod" ? eq(projectEnvironments.stage, "production") : undefined,
	);
	const rows = await getServiceDb()
		.select({
			environmentId: projectEnvironments.id,
			environmentName: projectEnvironments.name,
			stage: projectEnvironments.stage,
			envRegion: projectEnvironments.region,
			projectName: projects.project_name,
			projectRegion: projects.region,
			cloud: cloudIdentities.provider,
		})
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.leftJoin(cloudIdentities, eq(projects.cloud_identity_id, cloudIdentities.id))
		.where(where)
		.orderBy(projects.project_name, projectEnvironments.name)
		.limit(EXPORT_LIMITS.environments + 1);
	return rows.map((r) => ({
		environmentId: r.environmentId,
		projectName: r.projectName,
		environmentName: r.environmentName,
		stage: r.stage,
		cloud: r.cloud ?? null,
		region: r.envRegion ?? r.projectRegion,
	}));
}

/** Jobs created by `at` (an export "as of" a date); nothing when the export is as of now. */
function createdBy(at: Date | null): SQL | undefined {
	return at ? sql`${jobs.created_at} <= ${at.toISOString()}::timestamptz` : undefined;
}

/**
 * The stored receipts of `environmentIds`' successful applies, newest first, at most the limit + 1 —
 * as of `at` when given (only applies that had finished by then).
 */
export async function queryExportReceipts(orgId: string, environmentIds: readonly string[], at: Date | null = null) {
	if (environmentIds.length === 0) return [];
	return getServiceDb()
		.select({
			jobId: jobs.id,
			environmentId: jobs.environment_id,
			createdAt: jobs.created_at,
			completedAt: jobs.completed_at,
			raw: sql<string>`(${jobs.execution_metadata} -> 'verify_receipt')::text`,
		})
		.from(jobs)
		.where(
			and(
				eq(jobs.org_id, orgId),
				inArray(jobs.environment_id, [...environmentIds]),
				eq(jobs.job_type, "DEPLOY"),
				eq(jobs.status, "SUCCESS"),
				sql`${jobs.execution_metadata} -> 'verify_receipt' is not null`,
				at ? sql`coalesce(${jobs.completed_at}, ${jobs.created_at}) <= ${at.toISOString()}::timestamptz` : undefined,
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(EXPORT_LIMITS.receipts + 1);
}

/** Each environment's latest drift checks (by `at` when given), newest first, at most the per-environment limit + 1. */
export async function queryExportDriftChecks(orgId: string, environmentId: string, at: Date | null = null) {
	const rows = await getServiceDb()
		.select({ jobId: jobs.id, meta: jobs.execution_metadata, createdAt: jobs.created_at })
		.from(jobs)
		.where(
			and(
				eq(jobs.org_id, orgId),
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "DETECT_DRIFT"),
				eq(jobs.status, "SUCCESS"),
				sql`${jobs.execution_metadata} -> 'drift_posture' is not null`,
				createdBy(at),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(EXPORT_LIMITS.driftChecksPerEnv + 1);
	const checks = rows.flatMap((c) => {
		const p = c.meta?.drift_posture;
		return p ? [{ jobId: c.jobId, at: p.scanned_at ?? c.createdAt.toISOString(), inSync: p.in_sync, drifted: p.drifted }] : [];
	});
	const capped = checks.length > EXPORT_LIMITS.driftChecksPerEnv;
	return { checks: checks.slice(0, EXPORT_LIMITS.driftChecksPerEnv).reverse(), capped };
}

/** The exceptions recorded on `environmentIds` (by `at` when given), newest first. */
export async function queryExportExceptions(
	orgId: string,
	environmentIds: readonly string[],
	at: Date | null = null,
): Promise<BundleException[]> {
	if (environmentIds.length === 0) return [];
	const rows = await getServiceDb()
		.select({ jobId: jobs.id, environmentId: jobs.environment_id, override: jobs.verify_override, createdAt: jobs.created_at })
		.from(jobs)
		.where(
			and(
				eq(jobs.org_id, orgId),
				inArray(jobs.environment_id, [...environmentIds]),
				sql`${jobs.verify_override} is not null`,
				createdBy(at),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(EXPORT_LIMITS.receipts);
	return rows.flatMap((r) =>
		r.override
			? [
					{
						jobId: r.jobId,
						environmentId: r.environmentId,
						controls: r.override.controls,
						reason: r.override.reason,
						by: r.override.by,
						expiry: r.override.expiry || null,
						endedAt: r.override.ended_at ?? null,
						endedBy: r.override.ended_by ?? null,
						endedNote: r.override.ended_note ?? null,
						recordedAt: r.createdAt.toISOString(),
					},
				]
			: [],
	);
}
