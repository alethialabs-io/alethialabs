// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Requesting an approval (spec §4.3): the one call behind `POST /api/approvals`, and behind the MCP
// `request_apply` / `request_destroy` tools and the in-product agent when they arrive. It never queues
// a job; it records what a person will be asked to approve.

import { and, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { applyApprovals, jobs } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import { APPLY_APPROVAL_EVENTS, APPLY_APPROVAL_LIVE } from "@/lib/state-machines/apply-approval";
import { bindingStaleReason, type Executor, staleMessage } from "./binding";
import { readAgentPolicy, readEnvironment } from "./context";
import { enterpriseAgentPolicy } from "./enterprise-policy";
import { approvalKind } from "./kinds";
import { planDigestOf } from "./plan-binding";
import { applyRequirement, policyRefusalMessage } from "./policy";
import { raiseApprovalWaiting, resolveApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { ApprovalError } from "./refusal";
import { actorFromScope, systemActor } from "@/lib/events/actor";
import { APPROVAL_RECORD_COLUMNS, type ApprovalOutbox } from "./events";
import type { ApplyOperation } from "./types";

/** The longest requester note kept. It is untrusted text, shown as such. */
export const MAX_REASON_LENGTH = 500;

/** What is asked for. */
export interface ApprovalRequestInput {
	/** The reviewed PLAN job: an apply plan for a deploy, a destroy-mode plan for a destroy. */
	planJobId: string;
	operation: ApplyOperation;
	/** The requester's note, untrusted. */
	reason?: string | null;
}

/**
 * Records a pending approval for `actor` to `operation` the plan `input.planJobId`, or returns the live
 * one this same credential already asked for (idempotent on plan, operation and requester). Runs in
 * `db`, which the caller opens in the actor's tenancy scope.
 *
 * Refused (an {@link ApprovalError}) when the actor lacks the PDP verb on the project, when the plan is
 * not this org's, is not the kind of plan the operation runs (a destroy is approved only against a
 * destroy-mode plan, a deploy never against one), has not succeeded, has no digest, failed
 * verification or is no longer current, and
 * when the org's agent policy refuses the operation outright (including, through the enterprise agent
 * policy, an OAuth client outside the org's allow-list). A pending approval of an older plan for
 * the same environment and operation is marked superseded.
 *
 * The Activity rows it causes (#10688) go to `outbox`, written once the caller's transaction commits
 * (lib/approvals/events.ts `withApprovalRecord`): `approval.requested` for a request this call created
 * (a repeat that returns the live one records nothing), and `approval.expired` for a live request of the
 * same requester it found past its expiry.
 */
export async function requestApproval(
	db: Executor,
	actor: Actor,
	input: ApprovalRequestInput,
	outbox: ApprovalOutbox,
): Promise<ApplyApproval> {
	const [plan] = await db
		.select({
			id: jobs.id,
			org_id: jobs.org_id,
			project_id: jobs.project_id,
			environment_id: jobs.environment_id,
			status: jobs.status,
			configuration_hash: jobs.configuration_hash,
			plan_sha256: jobs.plan_sha256,
			execution_metadata: jobs.execution_metadata,
			destroy_plan: jobs.destroy_plan,
		})
		.from(jobs)
		.where(and(eq(jobs.id, input.planJobId), eq(jobs.job_type, "PLAN")))
		.limit(1);
	if (!plan || plan.org_id !== actor.orgId || !plan.project_id || !plan.environment_id) {
		throw new ApprovalError("not_found", "That plan was not found in this organization.");
	}
	const { project_id: projectId, environment_id: environmentId } = plan;
	// The request needs the verb it would unlock; a token's scopes and projects narrow it (getPdp).
	const verb = input.operation === "deploy" ? "deploy" : "destroy";
	const decision = await getPdp().can(actor, verb, { type: "project", id: projectId });
	if (!decision.allowed) throw new ApprovalError("not_found", "That plan was not found in this organization.");

	const environment = await readEnvironment(db, projectId, environmentId);
	if (!environment) throw new ApprovalError("not_found", "That plan's environment was not found.");
	const policy = await readAgentPolicy(db, actor.orgId);
	const requirement = applyRequirement({
		credential: actor.credential,
		operation: input.operation,
		stage: environment.stage,
		policy,
		tokenAutoApprovesEnvironment: false,
	});
	if (requirement.kind === "refused") {
		throw new ApprovalError("not_permitted", policyRefusalMessage(requirement.reason, input.operation));
	}
	// An agent's OAuth client outside the org's allow-list may not ask (enterprise-policy.ts).
	const enterprise = await enterpriseAgentPolicy();
	if (enterprise && actor.credential === "agent_oauth") {
		const refusal = await enterprise.oauthClientRefusal(actor.orgId, policy, actor.credentialRef ?? null);
		if (refusal) throw new ApprovalError("not_permitted", refusal);
	}

	// The plan's kind is part of what is approved: a destroy tears down exactly a destroy plan, and a
	// deploy never applies one. Each approval kind says which plans it takes (./kinds/<kind>.ts).
	const planRefusal = approvalKind(input.operation)?.planRefusal?.(plan) ?? null;
	if (planRefusal) throw new ApprovalError("plan_not_approvable", planRefusal);
	if (plan.status !== "SUCCESS") {
		throw new ApprovalError("plan_not_approvable", `Plan ${plan.id} has not succeeded (status ${plan.status}).`);
	}
	const digest = planDigestOf(plan);
	if (!digest) {
		throw new ApprovalError("plan_not_approvable", `Plan ${plan.id} has no recorded plan digest. Plan again.`);
	}
	if (plan.execution_metadata?.verify_receipt?.receipt?.verdict === "fail") {
		throw new ApprovalError(
			"plan_not_approvable",
			`Plan ${plan.id} failed verification, and an approval does not waive a failed verification.`,
		);
	}
	const binding = { environment_id: environmentId, operation: input.operation, plan_job_id: plan.id, plan_sha256: digest };
	const stale = await bindingStaleReason(db, binding);
	if (stale) throw new ApprovalError("plan_not_approvable", staleMessage(stale, input.operation));

	const credentialRef = actor.credentialRef ?? null;
	const sameRequester = and(
		eq(applyApprovals.plan_job_id, plan.id),
		eq(applyApprovals.operation, input.operation),
		eq(applyApprovals.requester_user_id, actor.userId),
		eq(applyApprovals.requester_credential, actor.credential),
		sql`coalesce(${applyApprovals.requester_credential_ref}, '') = ${credentialRef ?? ""}`,
	);
	// A live row past its expiry is expired (the machine's `expire`): it no longer holds the
	// idempotency slot.
	const expired = await db
		.update(applyApprovals)
		.set({ status: APPLY_APPROVAL_EVENTS.expire.to, updated_at: sql`now()` })
		.where(
			and(
				sameRequester,
				inArray(applyApprovals.status, [...APPLY_APPROVAL_EVENTS.expire.from]),
				lte(applyApprovals.expires_at, sql`now()`),
			),
		)
		.returning(APPROVAL_RECORD_COLUMNS);
	for (const row of expired) {
		resolveApprovalWaiting(actor.orgId, "apply", row.id, "expired");
		outbox.add({ event: "approval.expired", actor: systemActor("schedule"), approval: row });
	}
	// An older plan's live approval for this environment and operation is void now (§4.3): the
	// machine's `supersede`.
	const superseded = await db
		.update(applyApprovals)
		.set({ status: APPLY_APPROVAL_EVENTS.supersede.to, updated_at: sql`now()` })
		.where(
			and(
				inArray(applyApprovals.status, [...APPLY_APPROVAL_EVENTS.supersede.from]),
				eq(applyApprovals.environment_id, environmentId),
				eq(applyApprovals.operation, input.operation),
				ne(applyApprovals.plan_job_id, plan.id),
			),
		)
		.returning({ id: applyApprovals.id });
	for (const row of superseded) resolveApprovalWaiting(actor.orgId, "apply", row.id);

	const reason = input.reason?.trim().slice(0, MAX_REASON_LENGTH) || null;
	const created = await db
		.insert(applyApprovals)
		.values({
			org_id: actor.orgId,
			project_id: projectId,
			environment_id: environmentId,
			operation: input.operation,
			plan_job_id: plan.id,
			plan_sha256: digest,
			config_hash: plan.configuration_hash,
			requester_user_id: actor.userId,
			requester_credential: actor.credential,
			requester_credential_ref: credentialRef,
			reason,
			expires_at: sql`now() + make_interval(mins => ${policy.approvalTtlMinutes})`,
		})
		.onConflictDoNothing()
		.returning(APPROVAL_RECORD_COLUMNS);
	const [live] = await db
		.select()
		.from(applyApprovals)
		.where(and(sameRequester, inArray(applyApprovals.status, [...APPLY_APPROVAL_LIVE])))
		.limit(1);
	if (!live) throw new Error("apply_approvals: the requested approval was not readable after insert");
	// Asked, once: only the call whose insert created the row records it.
	const [inserted] = created;
	if (inserted) outbox.add({ event: "approval.requested", actor: actorFromScope(actor), approval: inserted });
	// "Waiting on a person" (lib/alerts/approval-alerts.ts). A repeated request returns the same live
	// approval, and its raise only bumps the one alert.
	if (live.status === "pending") {
		raiseApprovalWaiting({
			orgId: actor.orgId,
			kind: "apply",
			id: live.id,
			title: `Approval needed to ${input.operation} an environment`,
			summary: reason ?? undefined,
			projectId,
			environmentId,
		});
	}
	return live;
}
