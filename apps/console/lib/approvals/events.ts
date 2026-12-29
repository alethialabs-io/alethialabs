// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT HAPPENED TO ONE REQUEST, IN ORDER (approvals final design 2026-12-26 §9 item 7): the full
// review's Conversation tab. There is no events table. The story is assembled from rows that already
// exist: the request row (asked, its note), the request it replaced and the one that replaced it, the
// plan job (finished, how long), its verification and cost, the decision (who, when, the reason), the
// job that used the approval (started, finished or failed) and its receipt.
//
// `assembleApprovalEvents` is pure, so the order and the shape are tested without a database; the read
// (`readApprovalEventFacts`) only fetches the facts the request's own read does not carry.
//
// Only two texts are written by someone other than Alethia: the agent's note (`asked.note`) and the
// decider's reason (`decided.reason`). Both are UNTRUSTED and rendered as data; the note is labelled
// "unverified · written by the agent" wherever it is drawn. Counts, controls and cost are read from the
// plan job, never from the request.

import { and, eq, ne } from "drizzle-orm";
import { applyApprovals, jobs } from "@/lib/db/schema";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";
import { parseCostBreakdown } from "@/lib/plan/parse-cost";
import type { ApprovalDetail, PlanCounts } from "@/lib/queries/approvals";
import type { Executor } from "./binding";

/** One step of a request's story. Every `at` is an ISO instant; null only where the row has none. */
export type ApprovalEvent =
	/** The agent (or person) asked. `note` is UNTRUSTED agent text, null when none was given. */
	| { kind: "asked"; at: string; note: string | null }
	/** This request replaced an earlier one for the same environment, which can no longer be used. */
	| { kind: "replaces"; at: string; approvalId: string }
	/** The reviewed plan job finished. `counts` is read from its own output; null when it has none. */
	| { kind: "plan"; at: string | null; jobId: string; durationMs: number | null; counts: PlanCounts | null; destroy: boolean }
	/** The plan was verified against the catalogue, and what it costs a month afterwards. */
	| {
			kind: "verified";
			at: string | null;
			verdict: "pass" | "warn" | "fail" | "not_evaluable";
			controls: number;
			warnings: number;
			failures: number;
			monthly: number | null;
			/** The signed monthly change the plan makes; null when the breakdown states none. */
			diff: number | null;
			currency: string;
	  }
	/** A newer plan, design or state voided it. `byId` is the request that replaced it, when there is one. */
	| { kind: "superseded"; at: string | null; byId: string | null }
	/** A person decided. `reason` is the decider's UNTRUSTED text, given when denying. */
	| {
			kind: "decided";
			at: string | null;
			decision: "approved" | "rejected";
			approverUserId: string | null;
			approverName: string | null;
			reason: string | null;
	  }
	/** Approved and not used yet: it runs when the requester asks again, until `until`. */
	| { kind: "unused"; until: string }
	/** The window closed with no decision. Nothing ran. */
	| { kind: "expired"; at: string }
	/** The job that used this approval, once. */
	| { kind: "job_started"; at: string | null; jobId: string }
	/** How that job ended. `receipt` says it left a signed receipt. */
	| {
			kind: "job_finished";
			at: string | null;
			jobId: string;
			status: "succeeded" | "failed" | "cancelled";
			durationMs: number | null;
			error: string | null;
			receipt: boolean;
	  };

/** The facts the request's own read does not carry, fetched by {@link readApprovalEventFacts}. */
export interface ApprovalEventFacts {
	/** The request this one replaced, when it replaced one. */
	replacesId: string | null;
	/** The request that replaced this one, when it was superseded by a newer request. */
	replacedById: string | null;
	/** When this row last changed: the moment it was superseded, for a superseded request. */
	updatedAt: string | null;
	/** The plan job's timing, verification and cost; null for a project delete, which has no plan. */
	plan: {
		startedAt: string | null;
		completedAt: string | null;
		destroy: boolean;
		verify: { verdict: "pass" | "warn" | "fail" | "not_evaluable"; controls: number; warnings: number; failures: number } | null;
		monthly: number | null;
		/** The signed monthly change the plan makes; null when not stated. */
		diff: number | null;
		currency: string;
	} | null;
}

/** Milliseconds from `from` to `to`, or null when either is missing or they run backwards. */
function span(from: string | null, to: string | null): number | null {
	if (!from || !to) return null;
	const ms = Date.parse(to) - Date.parse(from);
	return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** A job status as the story tells it; null while it is still running. */
function jobEnd(status: string): "succeeded" | "failed" | "cancelled" | null {
	if (status === "SUCCESS") return "succeeded";
	if (status === "FAILED") return "failed";
	if (status === "CANCELLED") return "cancelled";
	return null;
}

/**
 * The story of `approval`, in order: asked, what it replaced, the plan, its verification, then how it
 * ended (superseded, decided, unused, expired) and the job that used it. A release and a project delete
 * have no plan step to verify; a request still waiting ends at its plan.
 */
export function assembleApprovalEvents(approval: ApprovalDetail, facts: ApprovalEventFacts): ApprovalEvent[] {
	const events: ApprovalEvent[] = [{ kind: "asked", at: approval.created_at, note: approval.note }];
	if (facts.replacesId) events.push({ kind: "replaces", at: approval.created_at, approvalId: facts.replacesId });
	if (approval.plan_job_id && facts.plan && approval.operation !== "release") {
		events.push({
			kind: "plan",
			at: facts.plan.completedAt,
			jobId: approval.plan_job_id,
			durationMs: span(facts.plan.startedAt, facts.plan.completedAt),
			counts: approval.plan_counts,
			destroy: facts.plan.destroy,
		});
		if (approval.operation === "deploy" && facts.plan.verify) {
			events.push({ kind: "verified", at: facts.plan.completedAt, ...facts.plan.verify, monthly: facts.plan.monthly, diff: facts.plan.diff, currency: facts.plan.currency });
		}
	}
	switch (approval.status) {
		case "superseded":
			events.push({ kind: "superseded", at: facts.updatedAt, byId: facts.replacedById });
			break;
		case "rejected":
			events.push({
				kind: "decided",
				at: approval.decided_at,
				decision: "rejected",
				approverUserId: approval.approver_user_id,
				approverName: approval.approver_name,
				reason: approval.decision_reason,
			});
			break;
		case "approved":
		case "consumed":
			events.push({
				kind: "decided",
				at: approval.decided_at,
				decision: "approved",
				approverUserId: approval.approver_user_id,
				approverName: approval.approver_name,
				reason: null,
			});
			if (approval.status === "approved") events.push({ kind: "unused", until: approval.expires_at });
			break;
		case "expired":
			events.push({ kind: "expired", at: approval.decided_at ?? approval.expires_at });
			break;
		case "pending":
			break;
	}
	const run = approval.outcome;
	if (run) {
		events.push({ kind: "job_started", at: run.job_started_at, jobId: run.job_id });
		const status = jobEnd(run.job_status);
		if (status) {
			events.push({
				kind: "job_finished",
				at: run.job_completed_at,
				jobId: run.job_id,
				status,
				durationMs: span(run.job_started_at, run.job_completed_at),
				error: run.job_error,
				receipt: run.has_receipt,
			});
		}
	}
	return events;
}

/** The verification summary of a plan job's metadata, or null when it was not verified. */
function verifyOf(meta: unknown): NonNullable<ApprovalEventFacts["plan"]>["verify"] {
	if (typeof meta !== "object" || meta === null || !("verify_result" in meta)) return null;
	const report = meta.verify_result;
	if (typeof report !== "object" || report === null || !("verdict" in report) || !("summary" in report)) return null;
	const { verdict, summary } = report;
	if (verdict !== "pass" && verdict !== "warn" && verdict !== "fail" && verdict !== "not_evaluable") return null;
	if (typeof summary !== "object" || summary === null) return null;
	const n = (key: string): number => {
		const value: unknown = key in summary ? Reflect.get(summary, key) : 0;
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	};
	return { verdict, controls: n("pass") + n("warn") + n("fail") + n("not_evaluable"), warnings: n("warn"), failures: n("fail") };
}

/** The monthly cost of a plan job's metadata; null when it has none, or none that parses. */
function costOf(meta: unknown): { monthly: number | null; diff: number | null; currency: string } {
	if (typeof meta !== "object" || meta === null || !("cost_breakdown" in meta)) return { monthly: null, diff: null, currency: "USD" };
	const raw = meta.cost_breakdown;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { monthly: null, diff: null, currency: "USD" };
	try {
		const cost = parseCostBreakdown(Object.fromEntries(Object.entries(raw)));
		return { monthly: cost.totalMonthlyCost, diff: readPlanCostTotals(raw)?.diffMonthly ?? null, currency: cost.currency };
	} catch {
		return { monthly: null, diff: null, currency: "USD" };
	}
}

/**
 * The facts of approval `approval` its own read does not carry. Run inside the viewer's actor scope,
 * after the request's read confirmed the viewer may see it.
 *
 * Replacement is exact, not guessed: `requestApproval` supersedes the older pending request for the
 * same environment and operation in the SAME transaction that inserts the new one, and both write the
 * transaction's `now()` — so the older row's `updated_at` equals the newer row's `created_at`.
 */
export async function readApprovalEventFacts(db: Executor, orgId: string, approval: ApprovalDetail): Promise<ApprovalEventFacts> {
	const [self] = await db
		.select({ updated_at: applyApprovals.updated_at, created_at: applyApprovals.created_at })
		.from(applyApprovals)
		.where(and(eq(applyApprovals.id, approval.id), eq(applyApprovals.org_id, orgId)))
		.limit(1);
	let replacesId: string | null = null;
	let replacedById: string | null = null;
	if (self && approval.environment_id) {
		const [older] = await db
			.select({ id: applyApprovals.id })
			.from(applyApprovals)
			.where(
				and(
					eq(applyApprovals.org_id, orgId),
					eq(applyApprovals.environment_id, approval.environment_id),
					eq(applyApprovals.operation, approval.operation),
					eq(applyApprovals.status, "superseded"),
					eq(applyApprovals.updated_at, self.created_at),
					ne(applyApprovals.id, approval.id),
				),
			)
			.limit(1);
		replacesId = older?.id ?? null;
		if (approval.status === "superseded") {
			const [newer] = await db
				.select({ id: applyApprovals.id })
				.from(applyApprovals)
				.where(
					and(
						eq(applyApprovals.org_id, orgId),
						eq(applyApprovals.environment_id, approval.environment_id),
						eq(applyApprovals.operation, approval.operation),
						eq(applyApprovals.created_at, self.updated_at),
						ne(applyApprovals.id, approval.id),
					),
				)
				.limit(1);
			replacedById = newer?.id ?? null;
		}
	}
	let plan: ApprovalEventFacts["plan"] = null;
	if (approval.plan_job_id) {
		const [job] = await db
			.select({
				started_at: jobs.started_at,
				completed_at: jobs.completed_at,
				destroy_plan: jobs.destroy_plan,
				execution_metadata: jobs.execution_metadata,
			})
			.from(jobs)
			.where(and(eq(jobs.id, approval.plan_job_id), eq(jobs.org_id, orgId)))
			.limit(1);
		if (job) {
			plan = {
				startedAt: job.started_at?.toISOString() ?? null,
				completedAt: job.completed_at?.toISOString() ?? null,
				destroy: job.destroy_plan,
				verify: verifyOf(job.execution_metadata),
				...costOf(job.execution_metadata),
			};
		}
	}
	return { replacesId, replacedById, updatedAt: self?.updated_at.toISOString() ?? null, plan };
}
