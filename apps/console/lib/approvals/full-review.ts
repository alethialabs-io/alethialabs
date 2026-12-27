// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FULL-REVIEW FACTS OF A STORED REQUEST (approvals final design 2026-12-26 §2, §12 PR 6). The pure
// rule is `reviewKind` (./review-kind.ts); this reads what it needs from the database: the plan job's
// own counts, the target's stage, and whether the org requires a second approver on production. The
// decision (./decide.ts) refuses an approve without the review's acknowledgement on its answer; the
// approvals API and the MCP tools use it to hand out a link that opens straight onto the full review
// (`approve_url` / `approve_path`) for those requests, so the person who follows it lands where the
// request can be approved.

import { eq } from "drizzle-orm";
import { jobs } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import { type PlanSummary, parsePlanJSON } from "@/lib/plan/parse-plan";
import type { Executor } from "./binding";
import { readAgentPolicy, readApprovalTarget } from "./context";
import { enterpriseAgentPolicy } from "./enterprise-policy";
import { changedResources, type ReviewKind, reviewKind } from "./review-kind";

/** A plan job's resource counts from its stored plan; null when it has none (or there is no plan job). */
export async function readPlanCounts(db: Executor, planJobId: string | null): Promise<PlanSummary["counts"] | null> {
	if (!planJobId) return null;
	const [row] = await db.select({ execution_metadata: jobs.execution_metadata }).from(jobs).where(eq(jobs.id, planJobId)).limit(1);
	const plan = row?.execution_metadata?.plan_result;
	return plan ? parsePlanJSON(plan).counts : null;
}

/**
 * Why stored request `approval` is approved only in the full review, as anyone OTHER than its requester
 * would meet it — the person a link is handed to. Null when it is not waiting, or may be approved in
 * the inbox. A production second-person review counts: whoever follows the link and may decide is, by
 * the rule, not the requester.
 */
export async function requestReviewKind(
	db: Executor,
	approval: Pick<ApplyApproval, "org_id" | "operation" | "status" | "project_id" | "environment_id" | "plan_job_id">,
): Promise<ReviewKind | null> {
	if (approval.status !== "pending") return null;
	if (approval.operation === "destroy" || approval.operation === "delete_project") return "destroy";
	const [counts, target] = await Promise.all([readPlanCounts(db, approval.plan_job_id), readApprovalTarget(db, approval)]);
	let secondPersonRule = false;
	if (target?.stage === "production") {
		const enterprise = await enterpriseAgentPolicy();
		if (enterprise) {
			const policy = await readAgentPolicy(db, approval.org_id);
			secondPersonRule = await enterprise.sessionApplyNeedsSecondPerson(approval.org_id, policy, "deploy", "production");
		}
	}
	return reviewKind({
		operation: approval.operation,
		status: approval.status,
		canApprove: true,
		resourceCount: changedResources(counts),
		stage: target?.stage ?? null,
		secondPersonRule,
		deciderIsRequester: false,
	});
}
