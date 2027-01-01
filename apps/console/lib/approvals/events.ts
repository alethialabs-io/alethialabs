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

import { and, eq, gte, inArray, like, ne, sql } from "drizzle-orm";
import { getServiceDb, withActorScope, type Tx } from "@/lib/db";
import { applyApprovals, authzActivityLog, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import type { Actor } from "@/lib/authz/types";
import { actorFromScope, systemActor, type EventActor } from "@/lib/events/actor";
import { recordAfterCommit } from "@/lib/events/lost-write";
import { type ActivityEventInput, recordActivityEvent } from "@/lib/events/record";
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

// ── The approval's Activity rows (#10688, GP-X-11) ───────────────────────────────────────────────────
//
// `approval.requested`, `approval.approved`, `approval.denied` and `approval.expired` are Activity rows,
// and through the log they are audit-stream events (ee/src/audit-stream reads the log). Each carries the
// approval, the plan job, the environment, the plan digest and the plan's monthly cost change — a
// reference and a number, never plan output.
//
// They are written AFTER the approval's transaction commits: the approval engine runs in the actor's
// RLS scope, where the app role may not insert into the WORM log, and a row written on another
// connection before the commit could record a request the transaction then rolled back. So the engine
// does not write them; it adds them to an OUTBOX, and {@link withApprovalRecord} — the only way to get
// one — flushes it after `withActorScope` commits. `requestApproval` and `decideApproval` REQUIRE the
// outbox, so a caller cannot reach the engine without the flush (tests/lib/approvals/outbox-callers
// .test.ts walks every caller's syntax tree to prove it).
//
// The window left: the transaction committed and the process died before the flush. Nothing runs to
// count that. {@link missingApprovalActivity} finds the decided and expired approvals whose row is
// missing, so a reconcile can rebuild them from `apply_approvals`, which is the source of truth.

/** An approval event the log records. Each is in lib/events/catalogue.json. */
export type ApprovalActivityEvent = "approval.requested" | "approval.approved" | "approval.denied" | "approval.expired";

/** One pending approval row: the event, who caused it, and the approval as it was committed. */
export interface PendingApprovalActivity {
	event: ApprovalActivityEvent;
	actor: EventActor;
	approval: Pick<
		ApplyApproval,
		"id" | "org_id" | "project_id" | "environment_id" | "plan_job_id" | "plan_sha256" | "decision_reason"
	>;
}

/** The approval columns an Activity row is built from: what an UPDATE or INSERT … RETURNING reads back. */
export const APPROVAL_RECORD_COLUMNS = {
	id: applyApprovals.id,
	org_id: applyApprovals.org_id,
	project_id: applyApprovals.project_id,
	environment_id: applyApprovals.environment_id,
	plan_job_id: applyApprovals.plan_job_id,
	plan_sha256: applyApprovals.plan_sha256,
	decision_reason: applyApprovals.decision_reason,
};

/** The approval rows a transaction produced, written once it commits. */
export class ApprovalOutbox {
	readonly #pending: PendingApprovalActivity[] = [];
	#flushed = false;

	/** Adds one event to write after the commit. */
	add(entry: PendingApprovalActivity): void {
		if (this.#flushed) throw new Error("approval outbox: added to after its flush");
		this.#pending.push(entry);
	}

	/** What is waiting, in order (tests and the flush read it). */
	get pending(): readonly PendingApprovalActivity[] {
		return this.#pending;
	}

	/**
	 * Writes every pending row, in order, after the commit. A write that fails is counted and alerts
	 * (lib/events/lost-write.ts); it never fails the caller, whose approval has committed. Answers how
	 * many rows were written. A second flush writes nothing.
	 */
	async flush(): Promise<number> {
		if (this.#flushed) return 0;
		this.#flushed = true;
		let written = 0;
		for (const entry of this.#pending) {
			// The input's cost read is inside the guarded write: a failed read is a lost write, counted and
			// alerted like any other, never an exception thrown into a caller whose decision has committed.
			const ok = await recordAfterCommit(async () => writeApprovalActivity(entry.event, await approvalActivityInput(entry)), {
				path: "after_commit",
				event: entry.event,
				orgId: entry.approval.org_id,
			});
			if (ok) written += 1;
		}
		return written;
	}
}

/**
 * Runs `fn` in `actor`'s tenancy transaction with an {@link ApprovalOutbox}, and writes the outbox's
 * Activity rows once the transaction has committed. A transaction that throws rolls back and writes
 * nothing — there is nothing to record. The one way the approval engine's callers get an outbox.
 */
export async function withApprovalRecord<T>(
	actor: { userId: string; orgId: string },
	fn: (tx: Tx, outbox: ApprovalOutbox) => Promise<T>,
): Promise<T> {
	const outbox = new ApprovalOutbox();
	const result = await withActorScope(actor, (tx) => fn(tx, outbox));
	await outbox.flush();
	return result;
}

/** The plan job's monthly cost change, read from its own metadata in the approval's org; null when none. */
async function planCostDelta(orgId: string, planJobId: string | null): Promise<number | null> {
	if (!planJobId) return null;
	const [job] = await getServiceDb()
		.select({ execution_metadata: jobs.execution_metadata })
		.from(jobs)
		.where(and(eq(jobs.id, planJobId), eq(jobs.org_id, orgId)))
		.limit(1);
	return job ? costOf(job.execution_metadata).diff : null;
}

/**
 * The row one approval event becomes, without its event name (the writer names it, as a literal). The
 * resource is the project, so the project's own Activity lists it; the recorded name is the
 * environment's (the project's, for a project delete), read in the insert and scoped to the org.
 */
export async function approvalActivityInput(entry: PendingApprovalActivity): Promise<Omit<ActivityEventInput, "action" | "event">> {
	const { approval } = entry;
	const orgId = approval.org_id;
	const resourceName = approval.environment_id
		? sql`(select ${projectEnvironments.name} from ${projectEnvironments} where ${and(
				eq(projectEnvironments.id, approval.environment_id),
				eq(projectEnvironments.org_id, orgId),
			)})`
		: approval.project_id
			? sql`(select ${projects.project_name} from ${projects} where ${and(eq(projects.id, approval.project_id), eq(projects.org_id, orgId))})`
			: null;
	return {
		orgId,
		actor: entry.actor,
		resource: { type: "project", id: approval.project_id },
		resourceName,
		place: {
			projectId: approval.project_id,
			environmentId: approval.environment_id,
			jobId: approval.plan_job_id,
			approvalId: approval.id,
		},
		// The decider's reason, on a denial only: their own words, shown as data (it is already on the
		// approval row, bounded to 500 characters).
		reason: entry.event === "approval.denied" ? approval.decision_reason : null,
		details: approval.plan_sha256
			? { kind: "plan", plan_sha256: approval.plan_sha256, cost_delta_monthly: await planCostDelta(orgId, approval.plan_job_id) }
			: null,
	};
}

/** Writes one approval event. One call per event name, so the census reads each name as a literal. */
async function writeApprovalActivity(
	event: ApprovalActivityEvent,
	input: Omit<ActivityEventInput, "action" | "event">,
): Promise<void> {
	switch (event) {
		case "approval.requested":
			return recordActivityEvent({ ...input, action: "approval.requested", event: "approval.requested" });
		case "approval.approved":
			return recordActivityEvent({ ...input, action: "approval.approved", event: "approval.approved" });
		case "approval.denied":
			return recordActivityEvent({ ...input, action: "approval.denied", event: "approval.denied" });
		case "approval.expired":
			return recordActivityEvent({ ...input, action: "approval.expired", event: "approval.expired" });
	}
}

/** The approval columns {@link approvalEventsOf} reads. */
export type ApprovalRecordRow = PendingApprovalActivity["approval"] &
	Pick<ApplyApproval, "status" | "requester_user_id" | "requester_credential" | "requester_credential_ref" | "approver_user_id">;

/**
 * The events a committed approval row implies, with their actors, in the order they happened: every
 * request was asked; an approved or used one was approved by its approver; a rejected one was denied;
 * an expired one expired (Alethia). A superseded request has no event of its own beyond its asking.
 * Pure, so the rebuild below and its test read the same rule.
 */
export function approvalEventsOf(row: ApprovalRecordRow): PendingApprovalActivity[] {
	const requester: Actor = {
		userId: row.requester_user_id,
		orgId: row.org_id,
		credential: row.requester_credential,
		credentialRef: row.requester_credential_ref ?? undefined,
	};
	const out: PendingApprovalActivity[] = [{ event: "approval.requested", actor: actorFromScope(requester), approval: row }];
	const decider = (userId: string): EventActor => ({ kind: "person", personId: userId, via: "console", client: null, credentialRef: null, requestId: null });
	if ((row.status === "approved" || row.status === "consumed") && row.approver_user_id) {
		out.push({ event: "approval.approved", actor: decider(row.approver_user_id), approval: row });
	} else if (row.status === "rejected" && row.approver_user_id) {
		out.push({ event: "approval.denied", actor: decider(row.approver_user_id), approval: row });
	} else if (row.status === "expired") {
		out.push({ event: "approval.expired", actor: systemActor("schedule"), approval: row });
	}
	return out;
}

/**
 * The approval events of `orgId`'s approvals created since `since` that the Activity log does not hold:
 * what a process that died between an approval's commit and its outbox flush left out. The approvals
 * table is the source of truth; a row is missing when no `approval.*` row names that approval and event.
 * Org-scoped on both reads. `since` bounds the read (and keeps history from before #10688 out of it).
 */
export async function missingApprovalActivity(orgId: string, since: Date): Promise<PendingApprovalActivity[]> {
	const db = getServiceDb();
	const rows = await db
		.select({
			id: applyApprovals.id,
			org_id: applyApprovals.org_id,
			project_id: applyApprovals.project_id,
			environment_id: applyApprovals.environment_id,
			plan_job_id: applyApprovals.plan_job_id,
			plan_sha256: applyApprovals.plan_sha256,
			decision_reason: applyApprovals.decision_reason,
			status: applyApprovals.status,
			requester_user_id: applyApprovals.requester_user_id,
			requester_credential: applyApprovals.requester_credential,
			requester_credential_ref: applyApprovals.requester_credential_ref,
			approver_user_id: applyApprovals.approver_user_id,
		})
		.from(applyApprovals)
		.where(and(eq(applyApprovals.org_id, orgId), gte(applyApprovals.created_at, since)));
	if (rows.length === 0) return [];
	const recorded = await db
		.select({ approvalId: authzActivityLog.approval_id, event: authzActivityLog.event })
		.from(authzActivityLog)
		.where(
			and(
				eq(authzActivityLog.org_id, orgId),
				gte(authzActivityLog.ts, since),
				inArray(
					authzActivityLog.approval_id,
					rows.map((r) => r.id),
				),
				like(authzActivityLog.event, "approval.%"),
			),
		);
	const have = new Set(recorded.map((r) => `${r.approvalId}:${r.event}`));
	return rows.flatMap((row) => approvalEventsOf(row)).filter((e) => !have.has(`${e.approval.id}:${e.event}`));
}

/**
 * Writes the approval events {@link missingApprovalActivity} finds for `orgId` since `since`, through the
 * same outbox writer (counted on loss). Their time is now, not the decision's: the log is append-only
 * and ordered by its own clock. Answers how many rows it wrote.
 */
export async function rebuildApprovalActivity(orgId: string, since: Date): Promise<number> {
	const outbox = new ApprovalOutbox();
	for (const entry of await missingApprovalActivity(orgId, since)) outbox.add(entry);
	return outbox.flush();
}
