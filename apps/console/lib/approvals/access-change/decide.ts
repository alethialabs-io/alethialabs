// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Deciding an access change request, and applying an approved one (EDN-P1, #8737).
//
// WHO DECIDES. Only a person signed in to the console, with a sign-in younger than a day, who holds
// `member:manage_members` (the access settings' bar) in the request's org — the same rules as an
// apply approval (lib/approvals/decide.ts), so no token and no agent can approve its own request. The
// org's agent policy is read again on approve, and the enterprise different-approver rule is asked.
//
// WHAT APPROVING DOES. The decision is committed first (`pending` → `approved`, a compare-and-set, so
// two clicks cannot both win), then the setting's own console write runs AS THE APPROVING PERSON
// (`AccessChangeFamily.apply`, ./family.ts), with every check that write makes — so an approval can
// never do more than the approver could do directly. Its outcome is recorded: `applied`, or `failed`
// with the write's refusal. A process that dies between the two leaves the row `approved`; after a
// grace period the sweep in ./sweep.ts records it `failed` (interrupted). Nothing retries a write on
// its own.
//
// REJECTING OR EXPIRING CHANGES NOTHING: neither path reaches a family.

import { and, eq, sql } from "drizzle-orm";
import { resolveApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { ActionRefusal, FieldRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { accessChangeRequests } from "@/lib/db/schema";
import type { AccessChangeRow } from "@/lib/db/schema/access-change";
import { log } from "@/lib/observability/log";
import type { Executor } from "../binding";
import { type AgentPolicy, readAgentPolicy } from "../context";
import { type ApproveBlock, DECISION_REASON_MAX } from "../decidable";
import { DECIDER_SESSION_MAX_AGE_MS, type Decider } from "../decide";
import { type EnterpriseAgentPolicy, enterpriseAgentPolicy } from "../enterprise-policy";
import type { AccessChangeFamilies } from "./family";
import { AccessChangeError } from "./refusal";

/** The decision, and for a reject the person's optional reason. */
export interface AccessChangeDecisionInput {
	decision: "approve" | "reject";
	reason?: string | null;
}

/** What deciding produced: the decided row, or a refusal also recorded on the row (it expired). */
export type AccessChangeDecision = { ok: true; request: AccessChangeRow } | { ok: false; error: AccessChangeError };

/** The agent credentials the org's agent-access switch binds. */
const AGENT_CREDENTIALS = new Set(["agent_oauth", "agent_in_app"]);

/**
 * Whether `actor` may see the org's access change requests: the access settings' bar,
 * `member:manage_members`, asked of the PDP.
 */
export async function mayViewAccessChanges(actor: Actor): Promise<boolean> {
	const decision = await getPdp().can(actor, "manage_members", { type: "member" });
	return decision.allowed;
}

/** Whether `actor` is a person at the console who may decide access changes in their org. */
export async function mayDecideAccessChanges(actor: Actor): Promise<boolean> {
	if (actor.credential !== "session" || actor.ceiling) return false;
	return mayViewAccessChanges(actor);
}

/**
 * Why `deciderUserId` may not APPROVE access change `request` now, or null — the one answer the decision
 * (`decideAccessChange`) and the approvals inbox's tab split (lib/queries/approvals-inbox.ts) both read,
 * so the inbox cannot offer what the decision refuses. Agent access turned off binds the agent
 * credentials; the enterprise allow-list binds an `agent_oauth` client; the enterprise
 * different-approver rule binds the requester's own person. Deny is never blocked.
 */
export async function accessChangeApproveBlock(
	request: Pick<AccessChangeRow, "org_id" | "requester_credential" | "requester_credential_ref" | "requester_user_id">,
	policy: AgentPolicy,
	enterprise: EnterpriseAgentPolicy | null,
	deciderUserId: string,
): Promise<ApproveBlock | null> {
	if (AGENT_CREDENTIALS.has(request.requester_credential) && !policy.agentAccessEnabled) {
		return {
			reason: "agent_access_disabled",
			message: "Agent access was turned off for this organization after this was requested, so it can only be rejected.",
		};
	}
	if (!enterprise) return null;
	if (request.requester_credential === "agent_oauth") {
		const refusal = await enterprise.oauthClientRefusal(request.org_id, policy, request.requester_credential_ref ?? null);
		if (refusal) return { reason: "client_not_allowed", message: refusal };
	}
	const approver = await enterprise.approverRefusal(request.org_id, policy, request.requester_user_id, deciderUserId);
	if (approver) return { reason: "self_approval", message: approver };
	return null;
}

/**
 * Decides request `id` for `decider`, in `db` opened in the decider's tenancy scope. Throws an
 * {@link AccessChangeError} for a refusal that changes nothing; returns `{ ok: false }` for one that is
 * also recorded on the row (it expired), so the caller commits that. Never applies the change: an
 * approved row is applied by {@link applyAccessChange} once this transaction has committed.
 */
export async function decideAccessChange(
	db: Executor,
	decider: Decider,
	id: string,
	input: AccessChangeDecisionInput,
	now: Date = new Date(),
): Promise<AccessChangeDecision> {
	const { actor } = decider;
	if (actor.credential !== "session" || actor.ceiling) {
		throw new AccessChangeError("not_a_person", "An access change is decided by a person signed in to the console.");
	}
	if (now.getTime() - decider.sessionCreatedAt.getTime() > DECIDER_SESSION_MAX_AGE_MS) {
		throw new AccessChangeError("reauthentication_required", "Sign in again to decide this access change.");
	}
	const [request] = await db
		.select()
		.from(accessChangeRequests)
		.where(eq(accessChangeRequests.id, id))
		.limit(1)
		.for("update");
	if (!request || request.org_id !== actor.orgId || !(await mayDecideAccessChanges(actor))) {
		throw new AccessChangeError("not_found", "That access change was not found in this organization.");
	}
	if (request.status !== "pending") {
		throw new AccessChangeError("not_pending", `That access change is ${request.status}, not pending.`);
	}
	if (request.expires_at.getTime() <= now.getTime()) {
		await db
			.update(accessChangeRequests)
			.set({ status: "expired", updated_at: sql`now()` })
			.where(and(eq(accessChangeRequests.id, request.id), eq(accessChangeRequests.status, "pending")));
		resolveApprovalWaiting(request.org_id, "access_change", request.id, "expired");
		return { ok: false, error: new AccessChangeError("not_pending", "That access change expired before it was decided.") };
	}

	if (input.decision === "approve") {
		// The org's policy, read again now: a request that waited while agent access was turned off can
		// only be rejected, and the enterprise different-approver rule binds here as it does for a plan.
		const block = await accessChangeApproveBlock(
			request,
			await readAgentPolicy(db, request.org_id),
			await enterpriseAgentPolicy(),
			actor.userId,
		);
		if (block) throw new AccessChangeError(block.reason === "self_approval" ? "self_approval" : "policy_refused", block.message);
	}

	const reason = input.decision === "reject" ? input.reason?.trim().slice(0, DECISION_REASON_MAX) || null : null;
	const [decided] = await db
		.update(accessChangeRequests)
		.set({
			status: input.decision === "approve" ? "approved" : "rejected",
			approver_user_id: actor.userId,
			approver_session_id: decider.sessionId,
			decided_at: sql`now()`,
			decision_reason: reason,
			updated_at: sql`now()`,
		})
		.where(and(eq(accessChangeRequests.id, request.id), eq(accessChangeRequests.status, "pending")))
		.returning();
	if (!decided) throw new AccessChangeError("not_pending", "That access change was decided by someone else first.");
	resolveApprovalWaiting(decided.org_id, "access_change", decided.id);
	return { ok: true, request: decided };
}

/** The sentence a failed write is recorded with: the write's own refusal, or a generic one. */
function outcomeOf(err: unknown): string {
	if (err instanceof ForbiddenError) {
		return "You may not make this change yourself, so approving it could not make it.";
	}
	if (err instanceof ActionRefusal || err instanceof FieldRefusal || err instanceof AccessChangeError) {
		return err.message.slice(0, 500);
	}
	return "The change could not be made. Nothing was changed by this approval.";
}

/** What applying answered. */
export type AppliedAccessChange = { ok: true; request: AccessChangeRow } | { ok: false; request: AccessChangeRow; message: string };

/**
 * Runs approved request `request`'s change through its family's console write, as `approver`, and
 * records the outcome with `record` (a transaction in the approver's scope). Answers the final row.
 */
export async function applyAccessChange(
	approver: Actor,
	request: AccessChangeRow,
	families: AccessChangeFamilies,
	record: <T>(fn: (db: Executor) => Promise<T>) => Promise<T>,
): Promise<AppliedAccessChange> {
	if (request.status !== "approved") throw new Error(`access change ${request.id} is ${request.status}, not approved`);
	let failure: string | null = null;
	const family = families(request.feature);
	if (!family) {
		failure = "This setting can no longer be changed through an approval. Make the change in the console.";
	} else {
		try {
			await family.apply(approver, request.change);
		} catch (err) {
			failure = outcomeOf(err);
			if (!(err instanceof ForbiddenError || err instanceof ActionRefusal || err instanceof FieldRefusal)) {
				log.error("[access-change] the approved change's write failed", { err, request_id: request.id, feature: request.feature });
			}
		}
	}
	const [final] = await record((db) =>
		db
			.update(accessChangeRequests)
			.set(
				failure === null
					? { status: "applied", applied_at: sql`now()`, updated_at: sql`now()` }
					: { status: "failed", outcome: failure, updated_at: sql`now()` },
			)
			.where(and(eq(accessChangeRequests.id, request.id), eq(accessChangeRequests.status, "approved")))
			.returning(),
	);
	if (!final) throw new Error(`access change ${request.id}: the outcome could not be recorded`);
	return failure === null ? { ok: true, request: final } : { ok: false, request: final, message: failure };
}
