// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approval a merge leads to (spec git-app-pr-loop.md §4.4, §4.6; decisions D1 / M25), through the
// approval engine (lib/approvals, #6859) and nowhere else.
//
// The loop acts as the installation's installer under a `cli_session` credential (lib/git/pr-loop/
// loop-actor.ts). For that credential table 4.2 asks an approval for every deploy, so a deploy after a
// merge is queued only by consuming one — the queue gate (lib/approvals/gate.ts) is never skipped.
//
// The approval is REQUESTED by the loop exactly as any credential requests one (`requestApproval`:
// the PDP verb, the plan's kind, success, digest and verification, and the binding's currency are all
// checked there). Then, ONLY when every merge condition of §4.6 held, it is DECIDED by the person who
// merged — the merge is their decision — after the same policy re-read a console decision makes
// (`readApproveBlock`: the org's agent policy and, in enterprise, the different-approver rule). When
// that re-read refuses, the request is left PENDING, which is a console approval request like any
// other. So the merge never grants more than the merger could have granted by clicking Approve.

import { and, eq, inArray, sql } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { readApproveBlock } from "@/lib/approvals/decidable";
import { withApprovalRecord } from "@/lib/approvals/events";
import { requestApproval } from "@/lib/approvals/request";
import { withActorScope } from "@/lib/db";
import { applyApprovals } from "@/lib/db/schema";

/** What asking came to: the approval, and whether the merger's decision approved it. */
export interface MergeApprovalResult {
	approvalId: string;
	/** True when the approval is decided `approved` by the merger; false when it waits in the console. */
	approved: boolean;
}

/**
 * Requests the deploy approval of PLAN `planJobId` as the loop's `actor`, with `reason` as the
 * requester's note, and — when `mergerUserId` is given — decides it `approved` as that person, unless
 * the org's policy would refuse that person's approval. Idempotent: the engine returns the live
 * request of the same plan and credential, and one already approved stays approved.
 */
export async function requestMergeApproval(
	actor: Actor,
	planJobId: string,
	mergerUserId: string | null,
	reason: string,
): Promise<MergeApprovalResult> {
	// The request's and the merger's decision's Activity rows are written once this commits (#10688).
	return withApprovalRecord(actor, async (tx, outbox): Promise<MergeApprovalResult> => {
		const requested = await requestApproval(tx, actor, { planJobId, operation: "deploy", reason }, outbox);
		if (requested.status === "approved") return { approvalId: requested.id, approved: true };
		if (mergerUserId === null || requested.status !== "pending") return { approvalId: requested.id, approved: false };
		const block = await readApproveBlock(tx, requested, mergerUserId);
		if (block) return { approvalId: requested.id, approved: false };
		const [decided] = await tx
			.update(applyApprovals)
			.set({
				status: "approved",
				approver_user_id: mergerUserId,
				decided_at: sql`now()`,
				updated_at: sql`now()`,
			})
			.where(and(eq(applyApprovals.id, requested.id), eq(applyApprovals.status, "pending")))
			.returning({ id: applyApprovals.id });
		// Approved by the person who merged, through the merge (the git surface).
		if (decided) {
			outbox.add({
				event: "approval.approved",
				actor: { kind: "person", personId: mergerUserId, via: "git", client: null, credentialRef: null, requestId: null },
				approval: requested,
			});
		}
		return { approvalId: requested.id, approved: Boolean(decided) };
	});
}

/**
 * Marks a merge's approval `superseded` when the deploy it was minted for could not be queued (the
 * reviewed plan no longer matched the synced design, a quota, a gate), so an approval nobody will use
 * does not sit in the console as approved.
 */
export async function voidMergeApproval(actor: Actor, approvalId: string): Promise<void> {
	await withActorScope(actor, async (tx) => {
		await tx
			.update(applyApprovals)
			.set({ status: "superseded", updated_at: sql`now()` })
			.where(and(eq(applyApprovals.id, approvalId), inArray(applyApprovals.status, ["pending", "approved"])));
	});
}
