// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One environment's history for the Evidence page (#10095, S7 + S8).
//
// EARLIER APPLIES (S8): every successful DEPLOY of the environment that sealed a receipt, newest
// first, keyset-paged so every apply is reachable — who deployed it, the approval that admitted it
// (when one did), its verdict and the receipt as stored. The first row is the apply in force.
//
// DRIFT CHECKS (S7): the environment's recent drift checks (successful DETECT_DRIFT jobs that wrote a
// posture), oldest first, for the tick strip. Bounded to the latest DRIFT_CHECK_CAP — a strip of a
// year of hourly checks would draw nothing a person can read. A read of its own, not a list.
//
// VISIBILITY: the same as `evidence.page` — the environment must belong to a project of the addressed
// org that the reader may view. An environment outside that set reads as empty, never as an error
// that would confirm it exists.

import "server-only";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { getServiceDb } from "@/lib/db";
import { applyApprovals, jobs, projectEnvironments, projects, user } from "@/lib/db/schema";
import {
	type KeysetListPage,
	type KeysetPageRequest,
	keysetAfter,
	keysetFetchLimit,
	keysetListPage,
	keysetOrderBy,
	keysetPage,
	keysetSortKey,
} from "./keyset";
import type { PlanCounts } from "./approvals";
import type { ReceiptSignature } from "./evidence-posture";
import { countsOf, planCountsSqlOf } from "./plan-counts";
import type { SignedReceipt, VerifyStatus } from "@/types/jsonb.types";

/** The most drift checks the strip draws. */
export const DRIFT_CHECK_CAP = 60;

/** One earlier apply of an environment. */
export interface EvidenceApplyRow {
	/** The keyset id: the deploy job's id. */
	id: string;
	jobId: string;
	/** When it finished (else when it was queued), ISO. */
	at: string;
	/** When it was queued, ISO: the keyset's sort key. */
	queuedAt: string;
	/** Who deployed it, by name; null when the account is gone or has no name. */
	by: string | null;
	/** The approval that admitted it, when one did. */
	approval: { approvedBy: string | null; decidedAt: string | null } | null;
	verdict: VerifyStatus;
	/** Whether the receipt carries a signature (whether it MATCHES is the page read's S6 verdict). */
	signed: boolean;
	receipt: SignedReceipt;
	/** What the plan it ran changes; null when the deploy names no readable plan of this org. */
	counts?: PlanCounts | null;
	/** The server's signature verdict (S6), added by the procedure; absent when it was not decided. */
	signature?: ReceiptSignature;
}

/** One drift check, for a tick. */
export interface EvidenceDriftCheck {
	jobId: string;
	at: string;
	inSync: boolean;
	drifted: number;
}

/** A page of earlier applies. */
export type EvidenceHistoryPage = KeysetListPage<EvidenceApplyRow>;

/** The applies list's sort key: when the deploy was queued, truncated to the ms. */
const applySortKey = keysetSortKey(jobs.created_at);

/** `environmentId` as an environment of a project of `orgId` in `projectIds`, or nothing. */
function visibleEnvironment(orgId: string, projectIds: readonly string[], environmentId: string): SQL | undefined {
	return and(
		eq(projectEnvironments.id, environmentId),
		eq(projects.org_id, orgId),
		projectIds.length > 0 ? inArray(projects.id, [...projectIds]) : sql`false`,
	);
}

/** The project of `environmentId` when the environment is one the reader may see; otherwise null. */
export async function visibleEnvironmentProject(
	orgId: string,
	projectIds: readonly string[],
	environmentId: string,
): Promise<string | null> {
	const [env] = await getServiceDb()
		.select({ projectId: projectEnvironments.project_id })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(visibleEnvironment(orgId, projectIds, environmentId))
		.limit(1);
	return env?.projectId ?? null;
}

/** Whether `environmentId` is one the reader may see (see the header). */
export async function environmentVisible(orgId: string, projectIds: readonly string[], environmentId: string): Promise<boolean> {
	const [env] = await getServiceDb()
		.select({ id: projectEnvironments.id })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(visibleEnvironment(orgId, projectIds, environmentId))
		.limit(1);
	return Boolean(env);
}

/**
 * `environmentId`'s recent drift checks, oldest first, at most {@link DRIFT_CHECK_CAP}; empty when the
 * environment is not the reader's to see.
 */
export async function queryEvidenceDriftChecks(
	orgId: string,
	projectIds: readonly string[],
	environmentId: string,
): Promise<EvidenceDriftCheck[]> {
	if (!(await environmentVisible(orgId, projectIds, environmentId))) return [];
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
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(DRIFT_CHECK_CAP);
	return rows
		.flatMap((c) => {
			const p = c.meta?.drift_posture;
			return p ? [{ jobId: c.jobId, at: p.scanned_at ?? c.createdAt.toISOString(), inSync: p.in_sync, drifted: p.drifted }] : [];
		})
		.reverse();
}

/**
 * A page of `environmentId`'s earlier applies, newest first, over the projects in `projectIds` — the
 * ones the reader may view. Empty when the environment is not theirs to see.
 */
export async function queryEvidenceHistoryPage(
	orgId: string,
	projectIds: readonly string[],
	environmentId: string,
	page: KeysetPageRequest,
): Promise<EvidenceHistoryPage> {
	const db = getServiceDb();
	const first = page.cursor === undefined;
	if (!(await environmentVisible(orgId, projectIds, environmentId))) {
		return keysetListPage({ rows: [], nextCursor: null }, first ? { facets: null, universeEmpty: true } : null);
	}

	const deployer = alias(user, "history_deployer");
	const approver = alias(user, "history_approver");
	const planJob = alias(jobs, "history_plan_job");
	const applies = db
		.select({
			jobId: jobs.id,
			meta: jobs.execution_metadata,
			createdAt: jobs.created_at,
			completedAt: jobs.completed_at,
			deployerName: deployer.name,
			approvalId: applyApprovals.id,
			approverName: approver.name,
			decidedAt: applyApprovals.decided_at,
			planCounts: planCountsSqlOf(planJob),
		})
		.from(jobs)
		.leftJoin(deployer, eq(jobs.user_id, deployer.id))
		// The plan the deploy ran, in this org (a plan id is never read across orgs).
		.leftJoin(planJob, and(eq(jobs.plan_job_id, planJob.id), eq(planJob.org_id, orgId)))
		.leftJoin(applyApprovals, and(eq(jobs.approval_id, applyApprovals.id), eq(applyApprovals.org_id, orgId)))
		.leftJoin(approver, eq(applyApprovals.approver_user_id, approver.id))
		.where(
			and(
				eq(jobs.org_id, orgId),
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "DEPLOY"),
				eq(jobs.status, "SUCCESS"),
				sql`${jobs.execution_metadata} -> 'verify_receipt' is not null`,
				sql`${jobs.execution_metadata} -> 'verify_result' is not null`,
				keysetAfter(applySortKey, jobs.id, page.cursor),
			),
		)
		.orderBy(...keysetOrderBy(applySortKey, jobs.id))
		.limit(keysetFetchLimit(page.limit));
	const applyRows = await applies;

	const rows: EvidenceApplyRow[] = [];
	for (const r of applyRows) {
		const receipt = r.meta?.verify_receipt;
		const report = r.meta?.verify_result;
		if (!receipt || !report) continue;
		rows.push({
			id: r.jobId,
			jobId: r.jobId,
			at: (r.completedAt ?? r.createdAt).toISOString(),
			queuedAt: r.createdAt.toISOString(),
			by: r.deployerName ?? null,
			approval: r.approvalId ? { approvedBy: r.approverName ?? null, decidedAt: r.decidedAt?.toISOString() ?? null } : null,
			verdict: report.verdict,
			signed: Boolean(receipt.signature),
			receipt,
			counts: countsOf(r.planCounts),
		});
	}
	// The SQL already requires a receipt and a report, so no fetched row is skipped above and the
	// page's size and cursor are the fetch's.
	const cut = keysetPage(rows, page.limit, (a) => ({ at: a.queuedAt, id: a.id }));
	return keysetListPage(cut, first ? { facets: null, universeEmpty: cut.rows.length === 0 } : null);
}
