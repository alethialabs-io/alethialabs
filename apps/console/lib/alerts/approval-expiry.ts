// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approval expiry sweep (alert catalogue #6, "expires unanswered"). An approval's expiry used to
// be lazy: a pending row past `expires_at` read as expired (lib/queries/approvals.ts) but stayed
// `pending` until someone touched it, so nothing could ever say "this request lapsed unanswered".
//
// Each alert-scheduler tick records every pending apply/release/delete approval and every pending
// access-change request past its expiry as `expired` — the same transition the request and decide
// paths already make when they meet one (the machine's `expire` event) — and resolves its "Waiting on
// a person" alert with reason `expired`, which is told like any resolve.

import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { accessChangeRequests, applyApprovals } from "@/lib/db/schema";
import { APPLY_APPROVAL_EVENTS } from "@/lib/state-machines/apply-approval";
import { resolveApprovalWaiting } from "./approval-alerts";

/** The most rows of each kind one tick expires. */
export const APPROVAL_EXPIRY_BATCH = 200;

/** What one sweep expired. */
export interface ApprovalExpiryResult {
	approvals: number;
	accessChanges: number;
}

/**
 * Expires pending approvals and access-change requests past their expiry and resolves their alerts
 * with reason `expired`. Service role: it spans every org.
 */
export async function sweepExpiredApprovals(db = getServiceDb()): Promise<ApprovalExpiryResult> {
	const dueApprovals = db
		.select({ id: applyApprovals.id })
		.from(applyApprovals)
		.where(and(eq(applyApprovals.status, "pending"), lte(applyApprovals.expires_at, sql`now()`)))
		.limit(APPROVAL_EXPIRY_BATCH);
	const approvals = await db
		.update(applyApprovals)
		.set({ status: APPLY_APPROVAL_EVENTS.expire.to, updated_at: sql`now()` })
		.where(and(inArray(applyApprovals.id, dueApprovals), eq(applyApprovals.status, "pending")))
		.returning({ id: applyApprovals.id, org_id: applyApprovals.org_id });
	for (const row of approvals) resolveApprovalWaiting(row.org_id, "apply", row.id, "expired");

	const dueChanges = db
		.select({ id: accessChangeRequests.id })
		.from(accessChangeRequests)
		.where(and(eq(accessChangeRequests.status, "pending"), lte(accessChangeRequests.expires_at, sql`now()`)))
		.limit(APPROVAL_EXPIRY_BATCH);
	const changes = await db
		.update(accessChangeRequests)
		.set({ status: "expired", updated_at: sql`now()` })
		.where(and(inArray(accessChangeRequests.id, dueChanges), eq(accessChangeRequests.status, "pending")))
		.returning({ id: accessChangeRequests.id, org_id: accessChangeRequests.org_id });
	for (const row of changes) resolveApprovalWaiting(row.org_id, "access_change", row.id, "expired");

	return { approvals: approvals.length, accessChanges: changes.length };
}
