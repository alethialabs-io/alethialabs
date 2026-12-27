// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { environmentSecurity, projectEnvironments, projects } from "@/lib/db/schema";
import type { SecurityFinding } from "@/types/jsonb.types";

// The vulnerability findings of ONE environment (#10095, S11), read when the checks window opens
// its "No critical or high vulnerabilities" row. Not part of the list page: twenty findings per
// environment on every row of every page would be read for nobody. The same visibility as the
// list (lib/queries/evidence.ts): the environment's project must be one of the addressed org's
// projects that the reader may view.

/** One environment's findings. `scanned` false means no scan is on record (or Trivy is absent). */
export interface EvidenceFindings {
	environmentId: string;
	scanned: boolean;
	scannedAt: string | null;
	/** The most severe critical and high findings, at most 20, critical first, fixable first. */
	findings: SecurityFinding[];
	/** How many such findings the scan had before that cap. */
	total: number;
}

/**
 * The findings of `environmentId`, or null when it is not an environment of a project the reader
 * may view in `orgId` — the same answer for one that does not exist, so the read says nothing about
 * other tenants. A visible environment with no scan on record answers `scanned: false`.
 */
export async function queryEnvironmentFindings(
	orgId: string,
	projectIds: readonly string[],
	environmentId: string,
): Promise<EvidenceFindings | null> {
	const db = getServiceDb();
	const [env] = await db
		.select({ id: projectEnvironments.id, projectId: projectEnvironments.project_id })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(
			and(
				eq(projectEnvironments.id, environmentId),
				eq(projects.org_id, orgId),
				projectIds.length > 0 ? inArray(projects.id, [...projectIds]) : sql`false`,
			),
		)
		.limit(1);
	if (!env) return null;
	const [row] = await db
		.select({
			scanned: environmentSecurity.scanned,
			scannedAt: environmentSecurity.scanned_at,
			findings: environmentSecurity.findings,
			total: environmentSecurity.findings_total,
		})
		.from(environmentSecurity)
		.where(and(eq(environmentSecurity.project_id, env.projectId), eq(environmentSecurity.environment_id, env.id)))
		.limit(1);
	if (!row) return { environmentId: env.id, scanned: false, scannedAt: null, findings: [], total: 0 };
	return {
		environmentId: env.id,
		scanned: row.scanned,
		scannedAt: row.scannedAt.toISOString(),
		findings: row.findings,
		total: Math.max(row.total, row.findings.length),
	};
}
