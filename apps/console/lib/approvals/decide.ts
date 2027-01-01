// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Deciding an approval (spec §4.3): only a person signed in to the console, with a recent sign-in,
// who holds the PDP verb on the project. Every other credential kind is refused, so no token and no
// agent can approve its own request. When the org requires a different approver and holds the
// enterprise entitlement for it, the requester's own person is refused too (enterprise-policy.ts); in
// core a person may approve what their own agent asked (decision D6). Approving also re-reads the
// org's agent policy (decidable.ts), and a deny may carry the person's reason. A request that is
// approved only in the full review (review-kind.ts: a destroy or project delete, a plan over 25
// resources, a production second-person review) is refused unless the review route sent the approve.

import { and, eq, inArray, sql } from "drizzle-orm";
import { resolveApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { applyApprovals } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import { APPLY_APPROVAL_EVENTS } from "@/lib/state-machines/apply-approval";
import { bindingStaleReason, type Executor, staleMessage } from "./binding";
import { readAgentPolicy, readApprovalTarget } from "./context";
import { DECISION_REASON_MAX, resolveApproveBlock } from "./decidable";
import { enterpriseAgentPolicy } from "./enterprise-policy";
import { readPlanCounts } from "./full-review";
import { approvalKind } from "./kinds";
import { approvalVerb } from "./policy";
import { ApprovalError } from "./refusal";
import { actorFromScope, systemActor } from "@/lib/events/actor";
import type { ApprovalOutbox } from "./events";
import { DECIDER_SESSION_MAX_AGE_MS } from "./session-age";
import { changedResources, FULL_REVIEW_RESOURCE_THRESHOLD, type ReviewKind, reviewKind } from "./review-kind";

export { DECIDER_SESSION_MAX_AGE_MS } from "./session-age";

/** The person deciding, as `decideApplyApproval` (app/server/actions/approvals.ts) reads them from the console session. */
export interface Decider {
	actor: Actor;
	/** The Better Auth session the decision is made in. */
	sessionId: string;
	/** When that session was created, i.e. when the person last signed in. */
	sessionCreatedAt: Date;
}

/**
 * The decision, and for a destroy the environment name (for a project delete, the project name) the
 * person typed to confirm it.
 */
export interface DecisionInput {
	decision: "approve" | "reject";
	confirmEnvironmentName?: string | null;
	/** Why the person denied it (optional, at most 500 characters). Ignored on approve. */
	reason?: string | null;
	/**
	 * The approve was made in the full review (`/{org}/~/approvals/<id>`), which only that route sends.
	 * A request {@link reviewKind} names is refused without it (`full_review_required`). It is an
	 * acknowledgement that the person was shown the complete form, not a permission: every other check
	 * still runs. Ignored on reject.
	 */
	fullReview?: boolean;
}

/** The reason to store for `input`: a trimmed, non-empty reason on a reject, else null. */
export function decisionReasonOf(input: DecisionInput): string | null {
	if (input.decision !== "reject") return null;
	const reason = input.reason?.trim();
	return reason ? reason.slice(0, DECISION_REASON_MAX) : null;
}

/** What deciding produced: the decided row, or a refusal recorded on the row (expired, superseded). */
export type DecisionResult = { ok: true; approval: ApplyApproval } | { ok: false; error: ApprovalError };

/**
 * Decides approval `approvalId` for `decider`, in `db` opened in the decider's tenancy scope. Throws
 * an {@link ApprovalError} for a refusal that changes nothing; returns `{ ok: false }` for one that is
 * also recorded on the row (it expired, or its plan was superseded), so the caller commits that.
 *
 * The Activity row it causes (#10688) goes to `outbox`, written once the caller's transaction commits
 * (lib/approvals/events.ts `withApprovalRecord`): `approval.approved` or `approval.denied` as the
 * deciding person, or `approval.expired` as Alethia when the request had run out. A refusal that changes
 * nothing records nothing here (the PDP records a denied verb itself).
 */
export async function decideApproval(
	db: Executor,
	decider: Decider,
	approvalId: string,
	input: DecisionInput,
	outbox: ApprovalOutbox,
	now: Date = new Date(),
): Promise<DecisionResult> {
	const { actor } = decider;
	if (actor.credential !== "session" || actor.ceiling) {
		throw new ApprovalError("not_a_person", "An approval is decided by a person signed in to the console.");
	}
	if (now.getTime() - decider.sessionCreatedAt.getTime() > DECIDER_SESSION_MAX_AGE_MS) {
		throw new ApprovalError("reauthentication_required", "Sign in again to decide this approval.");
	}

	const [approval] = await db
		.select()
		.from(applyApprovals)
		.where(eq(applyApprovals.id, approvalId))
		.limit(1)
		.for("update");
	if (!approval || approval.org_id !== actor.orgId) {
		throw new ApprovalError("not_found", "That approval was not found in this organization.");
	}
	// The verb a decider needs: the operation itself (deploy, destroy, release), or `destroy` for a
	// project delete (#8877). A project-delete approval whose project is gone decides nothing.
	if (!approval.project_id) throw new ApprovalError("not_found", "That approval was not found in this organization.");
	const allowed = await getPdp().can(actor, approvalVerb(approval.operation), { type: "project", id: approval.project_id });
	if (!allowed.allowed) throw new ApprovalError("not_found", "That approval was not found in this organization.");

	if (approval.status !== "pending") {
		throw new ApprovalError("not_pending", `That approval is ${approval.status}, not pending.`);
	}
	if (approval.expires_at.getTime() <= now.getTime()) {
		resolveApprovalWaiting(approval.org_id, "apply", approval.id, "expired");
		const error = await markVoid(db, approval.id, "expire", "That approval expired before it was decided.");
		outbox.add({ event: "approval.expired", actor: systemActor("schedule"), approval });
		return { ok: false, error };
	}
	const stale = await bindingStaleReason(db, approval);
	if (stale) {
		resolveApprovalWaiting(approval.org_id, "apply", approval.id);
		return { ok: false, error: await markVoid(db, approval.id, "supersede", staleMessage(stale, approval.operation)) };
	}

	if (input.decision === "approve") {
		// The org's policy, read again now (G14): a request that waited while agent access was turned
		// off, while agents were kept off production, or (enterprise) while its app left the allow-list
		// can only be denied; the enterprise different-approver rule is asked here too.
		const policy = await readAgentPolicy(db, approval.org_id);
		const target = await readApprovalTarget(db, approval);
		const enterprise = await enterpriseAgentPolicy();
		const block = await resolveApproveBlock(
			approval,
			{ policy, stage: target?.stage ?? "production", deciderUserId: actor.userId },
			enterprise,
		);
		if (block) {
			throw new ApprovalError(block.reason === "self_approval" ? "self_approval" : "policy_refused", block.message);
		}
		// Approved only in the full review (approvals final design 2026-12-26 §2): the review route says
		// so with `fullReview`; any other surface — the inbox pane, the in-app card — is refused here, so
		// a hidden button is never the only control. The plan's counts are read from the plan job.
		if (!input.fullReview) {
			const kind = reviewKind({
				operation: approval.operation,
				status: "pending",
				canApprove: true,
				resourceCount: changedResources(await readPlanCounts(db, approval.plan_job_id)),
				stage: target?.stage ?? null,
				secondPersonRule: enterprise
					? await enterprise.sessionApplyNeedsSecondPerson(approval.org_id, policy, "deploy", "production")
					: false,
				deciderIsRequester: approval.requester_user_id === actor.userId,
			});
			if (kind) throw new ApprovalError("full_review_required", FULL_REVIEW_MESSAGE[kind]);
		}
		// A destroy or a project delete is approved only by typing its target's name; each approval kind
		// says whether it needs that (./kinds/<kind>.ts).
		const confirmation = approvalKind(approval.operation)?.decisionConfirmation;
		if (confirmation && (!target || input.confirmEnvironmentName?.trim() !== target.name)) {
			throw new ApprovalError("confirmation_mismatch", confirmation.mismatchMessage);
		}
	}

	const [decided] = await db
		.update(applyApprovals)
		.set({
			status: input.decision === "approve" ? "approved" : "rejected",
			approver_user_id: actor.userId,
			approver_session_id: decider.sessionId,
			decided_at: sql`now()`,
			decision_reason: decisionReasonOf(input),
			updated_at: sql`now()`,
		})
		.where(and(eq(applyApprovals.id, approval.id), eq(applyApprovals.status, "pending")))
		.returning();
	if (!decided) throw new ApprovalError("not_pending", "That approval was decided by someone else first.");
	// Decided: nobody is waiting on a person any more (lib/alerts/approval-alerts.ts).
	resolveApprovalWaiting(decided.org_id, "apply", decided.id);
	// A decision is made in a console session only (checked at the top), so its surface is the console.
	const by = actorFromScope(actor, { via: "console" });
	if (decided.status === "approved") outbox.add({ event: "approval.approved", actor: by, approval: decided });
	else outbox.add({ event: "approval.denied", actor: by, approval: decided });
	return { ok: true, approval: decided };
}

/** The sentence a `full_review_required` refusal says, by why the request needs the full review. */
const FULL_REVIEW_MESSAGE: Record<ReviewKind, string> = {
	destroy: "A destroy or a project delete is approved in its full review, where everything it removes is listed.",
	big_plan: `A plan that changes more than ${FULL_REVIEW_RESOURCE_THRESHOLD} resources is approved in its full review, where every change is listed.`,
	second_person: "A production request under the second-approver rule is approved in its full review.",
};

/**
 * Voids the approval `id` by the machine's `expire` or `supersede` (lib/state-machines/apply-approval.ts)
 * and returns the refusal that says why. The caller holds the row locked FOR UPDATE and has read it
 * `pending`, so the event's from-set (pending or approved) matches exactly that row.
 */
async function markVoid(
	db: Executor,
	id: string,
	event: "expire" | "supersede",
	message: string,
): Promise<ApprovalError> {
	if (event === "expire") {
		await db
			.update(applyApprovals)
			.set({ status: APPLY_APPROVAL_EVENTS.expire.to, updated_at: sql`now()` })
			.where(and(eq(applyApprovals.id, id), inArray(applyApprovals.status, [...APPLY_APPROVAL_EVENTS.expire.from])));
	} else {
		await db
			.update(applyApprovals)
			.set({ status: APPLY_APPROVAL_EVENTS.supersede.to, updated_at: sql`now()` })
			.where(and(eq(applyApprovals.id, id), inArray(applyApprovals.status, [...APPLY_APPROVAL_EVENTS.supersede.from])));
	}
	return new ApprovalError("not_pending", message);
}
