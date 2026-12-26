// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHEN APPROVE LIVES ONLY IN THE FULL REVIEW (approvals final design 2026-12-26, §2; founder approval
// of the same day). Three kinds of waiting request are approved only on the review route
// (`/{org}/~/approvals/<id>`), where every resource and every check is in view:
//
//   1. a destroy or a project delete;
//   2. a plan that touches more than FULL_REVIEW_RESOURCE_THRESHOLD resources (create + update +
//      replace + delete, read from the plan job's own counts);
//   3. a second-person review: production, the org requires a second approver (the enterprise rule
//      behind `self_approval`), and the decider is not the requester.
//
// Pure and client-safe, so the inbox (which hides Approve and says why), the review route, the list
// read (which carries the answer on every row) and the decision (which REFUSES an approve that did not
// come from the review, lib/approvals/decide.ts) all ask the same function. The inbox's missing button
// is not the control; the decision's refusal is.

import type { EnvironmentStage } from "@/lib/db/schema/enums";
import type { ApprovalOperation, ApprovalStatus } from "./types";

/**
 * Past this many changed resources a plan is approved only in the full review. The inbox pane lists the
 * first 8; past about 25 the counts no longer say enough without the attribute diffs (§2, "Why 25").
 * One constant, so changing it is one diff.
 */
export const FULL_REVIEW_RESOURCE_THRESHOLD = 25;

/** Why a request is approved only in the full review. */
export type ReviewKind = "destroy" | "big_plan" | "second_person";

/** The facts {@link reviewKind} reads. */
export interface ReviewFacts {
	operation: ApprovalOperation;
	status: ApprovalStatus;
	/** The decider may approve it at all (holds the verb, is a console person, and no rule blocks it). */
	canApprove: boolean;
	/** The plan's changed resources (create + update + replace + delete); null when unknown. */
	resourceCount: number | null;
	/** The environment's stage; null when it names none (a project delete). */
	stage: EnvironmentStage | null;
	/** The org requires a second approver on production (entitled and turned on). */
	secondPersonRule: boolean;
	/** The decider is the person the request was made for. */
	deciderIsRequester: boolean;
}

/**
 * Why this request is approved only in the full review, or null when it may be approved where it is
 * shown. Null for anything that is not a pending request the decider can approve: there is no Approve
 * to move.
 */
export function reviewKind(facts: ReviewFacts): ReviewKind | null {
	if (facts.status !== "pending" || !facts.canApprove) return null;
	if (facts.operation === "destroy" || facts.operation === "delete_project") return "destroy";
	if (facts.resourceCount !== null && facts.resourceCount > FULL_REVIEW_RESOURCE_THRESHOLD) return "big_plan";
	if (facts.stage === "production" && facts.secondPersonRule && !facts.deciderIsRequester) return "second_person";
	return null;
}

/** A plan's changed resources, or null for no counts. */
export function changedResources(
	counts: { create: number; update: number; replace: number; delete: number } | null,
): number | null {
	return counts === null ? null : counts.create + counts.update + counts.replace + counts.delete;
}
