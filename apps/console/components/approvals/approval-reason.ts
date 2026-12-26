// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE RAIL'S SECOND AND THIRD LINES (approvals final design 2026-12-26 §1). Pure functions over an inbox
// row, so the rail, its tests and any later surface read one answer:
//
//   · the REASON line, shown only when it says something: production, more than 25 resources,
//     replaces n, removes n, a verification warning, a destroy, a release, a project delete, an access
//     change, a rule block — and on On others, who can decide. A staging deploy that removes nothing
//     has none.
//   · the SHORT OUTCOME of a decided row: what was decided, then what happened after
//     ("Approved → job failed", "Denied → nothing ran", "Approved → not used yet").
//
// The words live in the messages (`approvals.reason.*`, `approvals.short.*`); these return keys and
// numbers, never English.

import { FULL_REVIEW_RESOURCE_THRESHOLD, changedResources } from "@/lib/approvals/review-kind";
import { approvalVerb } from "@/lib/approvals/policy";
import type { InboxRow } from "@/lib/queries/approvals-inbox";

/** One fact of a plan's reason line, in display order. */
export type ReasonFact =
	| { key: "production" }
	| { key: "resources"; count: number }
	| { key: "replaces"; count: number }
	| { key: "removes"; count: number }
	| { key: "warnings"; count: number };

/** What a rail row's reason line says, or null when it would say nothing worth a line. */
export type ReasonLine =
	| { kind: "facts"; facts: ReasonFact[] }
	| { kind: "destroy"; count: number | null }
	| { kind: "release" }
	| { kind: "delete_project" }
	| { kind: "access"; summary: string }
	| { kind: "blocked" }
	| { kind: "deciders"; access: "deploy" | "destroy" | "release" | "access"; names: string[]; more: number; project: string | null };

/** The reason line of a waiting row (null on a decided one, and on a row with nothing to say). */
export function reasonLine(row: InboxRow): ReasonLine | null {
	if (row.tab === null) return null;
	if (row.tab === "others" && row.deciders) {
		const access = row.kind === "access" ? "access" : approvalVerb(row.operation);
		return {
			kind: "deciders",
			access,
			names: row.deciders.names,
			more: row.deciders.more,
			project: row.kind === "approval" ? row.project_name : null,
		};
	}
	// A rule-blocked request stays Waiting on you, because you can still deny it.
	if (row.tab === "mine" && row.block !== null && row.block !== "self_approval") return { kind: "blocked" };
	if (row.kind === "access") return { kind: "access", summary: row.summary };
	switch (row.operation) {
		case "destroy": {
			const counts = row.plan_counts;
			return { kind: "destroy", count: counts ? counts.delete + counts.replace : null };
		}
		case "release":
			return { kind: "release" };
		case "delete_project":
			return { kind: "delete_project" };
		case "deploy":
			break;
	}
	const facts: ReasonFact[] = [];
	if (row.environment_stage === "production") facts.push({ key: "production" });
	const total = changedResources(row.plan_counts);
	if (total !== null && total > FULL_REVIEW_RESOURCE_THRESHOLD) facts.push({ key: "resources", count: total });
	if (row.plan_counts && row.plan_counts.replace > 0) facts.push({ key: "replaces", count: row.plan_counts.replace });
	if (row.plan_counts && row.plan_counts.delete > 0) facts.push({ key: "removes", count: row.plan_counts.delete });
	if (row.verify_verdict === "warn" || row.verify_warnings > 0) facts.push({ key: "warnings", count: Math.max(1, row.verify_warnings) });
	return facts.length ? { kind: "facts", facts } : null;
}

/** What was decided, as the short outcome's first word. */
export type ShortDecision = "approved" | "denied" | "expired" | "replaced";

/** What happened after, as the short outcome's second word. */
export type ShortAfter =
	| "not_used_yet"
	| "running"
	| "succeeded"
	| "job_failed"
	| "cancelled"
	| "nothing_ran"
	| "applied"
	| "not_applied"
	| "nothing_changed";

/** A decided row's short outcome, and whether its second step went wrong (it is marked). */
export interface ShortOutcome {
	decision: ShortDecision;
	after: ShortAfter;
	/** The run failed or the write did not apply: the rail marks it. */
	failed: boolean;
}

/** The short outcome of a row that no longer waits; null for one that still does. */
export function shortOutcome(row: InboxRow): ShortOutcome | null {
	if (row.kind === "access") {
		switch (row.status) {
			case "pending":
				return null;
			case "approved":
				return { decision: "approved", after: "not_used_yet", failed: false };
			case "applied":
				return { decision: "approved", after: "applied", failed: false };
			case "failed":
				return { decision: "approved", after: "not_applied", failed: true };
			case "rejected":
				return { decision: "denied", after: "nothing_changed", failed: false };
			case "expired":
				return { decision: "expired", after: "nothing_changed", failed: false };
		}
	}
	switch (row.status) {
		case "pending":
			return null;
		case "approved":
			return { decision: "approved", after: "not_used_yet", failed: false };
		case "rejected":
			return { decision: "denied", after: "nothing_ran", failed: false };
		case "expired":
			return { decision: "expired", after: "nothing_ran", failed: false };
		case "superseded":
			return { decision: "replaced", after: "nothing_ran", failed: false };
		case "consumed": {
			switch (row.outcome?.job_status) {
				case "SUCCESS":
					return { decision: "approved", after: "succeeded", failed: false };
				case "FAILED":
					return { decision: "approved", after: "job_failed", failed: true };
				case "CANCELLED":
					return { decision: "approved", after: "cancelled", failed: false };
				default:
					return { decision: "approved", after: "running", failed: false };
			}
		}
	}
}
