// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// A PROJECT DELETE ASKED FOR OUTSIDE THE CONSOLE (#8877): the CLI (`alethia project delete`,
// app/api/cli/projects/[id]/delete) and the MCP `request_project_delete` tool. Both call
// `requestProjectDelete` below; the delete itself is `deleteProjectIn` (./project-delete.ts), the same
// function the console's Danger Zone runs, so the blocker re-check and the delete are one code path
// whatever the caller. The approval machinery is the release's (./release-request.ts), row for row.
//
// WHO WAITS FOR A PERSON is decided in ONE place: `applyRequirement` → `releaseRequirement`
// (lib/approvals/policy.ts), founder ruling 2026-12-05 — "same rules as release":
//
//   · a person's own CLI login (`cli_session`) deletes DIRECTLY, under the console's gates;
//   · an agent (MCP OAuth, the in-product agent, or a CLI request marked as made for one) and a
//     service token get `approval_required`: a pending `delete_project` approval a person approves in
//     the console, bound to the digest of the project's identity and its (empty) blocker list
//     (`projectDeleteDigest`). Calling again once it is approved consumes it and deletes.
//
// Before any of that: the project in the caller's org, `project:destroy` on it (the console's own
// project-delete permission; a scope-limited credential also needs the `destroy` scope,
// lib/authz/scope-ceiling.ts), the typed `org/project`, and nothing blocking the delete — a blocked
// delete is refused with `DeleteBlockedError` and its list, never turned into an approval.

import { and, eq, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { raiseApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { getPdp } from "@/lib/authz";
import { recordAllowed } from "@/lib/authz/activity";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { readAgentPolicy, readProjectTarget } from "@/lib/approvals/context";
import { enterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import { applyRequirement, policyRefusalMessage } from "@/lib/approvals/policy";
import { type ApprovalView, viewOf } from "@/lib/approvals/read";
import { ApprovalError } from "@/lib/approvals/refusal";
import { MAX_REASON_LENGTH } from "@/lib/approvals/request";
import { getServiceDb, type Tx, withActorScope } from "@/lib/db";
import { applyApprovals, projects } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import { type DeleteBlocker, DeleteBlockedError } from "./blockers";
import { listDeleteBlockers } from "./list";
import {
	deleteProjectIn,
	type ProjectDeleteSubject,
	projectDeleteDigest,
	projectDeleteRef,
	readProjectDeleteSubject,
} from "./project-delete";
import { removeStateCopies } from "./state-copies";

/** What a caller outside the console sends to delete a project. */
export interface ProjectDeleteCall {
	projectId: string;
	/** The typed `org/project` ({@link projectDeleteRef}). */
	confirmRef: string;
	/** Why, shown to the approver as untrusted text (at most 500 characters); null when none is given. */
	reason: string | null;
}

/** What a project-delete call answered. */
export type ProjectDeleteRequestOutcome =
	| {
			status: "deleted";
			/** The project's name as it was. */
			projectName: string;
			/** The approval the delete ran under; null for a person's own delete. */
			approvalId: string | null;
			/** The first 8 characters of the digest the delete was bound to (lib/deletion/project-delete.ts). */
			digestPrefix: string;
	  }
	| {
			status: "approval_required";
			/** The pending approval a person decides in the console. */
			approval: ApprovalView;
	  };

/** The not-found refusal: a project outside the caller's org reads exactly like a missing one. */
function notFound(): ApprovalError {
	return new ApprovalError("not_found", "That project was not found in this organization.");
}

/**
 * Project `projectId` for `actor`, after the org binding and the PDP: refused `not_found` when it is
 * not in the actor's org, and with a {@link ForbiddenError} when the actor lacks `project:destroy`.
 *
 * The org predicate comes FIRST: an org-wide grant matches any project id, so asking the PDP about a
 * project of another org would answer for something this org does not own (lib/promotions/org-binding.ts).
 */
export async function projectDeleteSubjectFor(actor: Actor, projectId: string): Promise<ProjectDeleteSubject> {
	const db = getServiceDb();
	const [project] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId)))
		.limit(1);
	if (!project) throw notFound();
	const decision = await getPdp().can(actor, "destroy", { type: "project", id: projectId });
	if (!decision.allowed) throw new ForbiddenError("destroy", { type: "project", id: projectId }, "project:destroy");
	const subject = await readProjectDeleteSubject(db, projectId);
	if (!subject) throw notFound();
	return subject;
}

/**
 * What the CLI reads before it asks for the confirmation: the project, the `org/project` to type, and
 * the blockers that stand now (empty when the delete may proceed). Needs `project:destroy`.
 */
export async function previewProjectDelete(
	actor: Actor,
	projectId: string,
): Promise<{ subject: ProjectDeleteSubject; ref: string; blockers: DeleteBlocker[] }> {
	const subject = await projectDeleteSubjectFor(actor, projectId);
	const blockers = await listDeleteBlockers(getServiceDb(), { kind: "project", projectId: subject.projectId });
	return { subject, ref: projectDeleteRef(subject), blockers };
}

/**
 * Deletes a project for a caller outside the console, or records the approval it waits for. See the
 * header for who waits. Throws an {@link ApprovalError}, a {@link ForbiddenError} or a
 * {@link DeleteBlockedError} for a refusal; each edge answers those in its own shape.
 */
export async function requestProjectDelete(actor: Actor, call: ProjectDeleteCall): Promise<ProjectDeleteRequestOutcome> {
	const subject = await projectDeleteSubjectFor(actor, call.projectId);
	const ref = projectDeleteRef(subject);
	if (call.confirmRef.trim() !== ref) {
		throw new ApprovalError("confirmation_mismatch", `Type ${ref} to delete it.`);
	}
	const reason = call.reason?.trim() || null;
	if (reason !== null && reason.length > MAX_REASON_LENGTH) {
		// Each edge validates the reason with its own schema first; reaching here is a caller's bug.
		throw new Error(`A project delete's reason is at most ${MAX_REASON_LENGTH} characters.`);
	}
	const db = getServiceDb();
	// A blocked delete is refused with its list, for every credential: no approval can unblock it.
	const blockers = await listDeleteBlockers(db, { kind: "project", projectId: subject.projectId });
	if (blockers.length > 0) throw new DeleteBlockedError("project", blockers);

	const policy = await readAgentPolicy(db, actor.orgId);
	const target = await readProjectTarget(db, subject.projectId);
	if (!target) throw notFound();
	// THE DECISION POINT: whether this credential deletes now or waits for a person.
	const requirement = applyRequirement({
		credential: actor.credential,
		operation: "delete_project",
		stage: target.stage,
		policy,
		tokenAutoApprovesEnvironment: false,
		onBehalfOfAgent: actor.onBehalfOfAgent === true,
	});
	switch (requirement.kind) {
		case "refused":
			throw new ApprovalError("not_permitted", policyRefusalMessage(requirement.reason, "delete_project"));
		case "none":
		case "automatic": {
			// A person's own delete: the console's path, in the person's own scope.
			const done = await withActorScope(actor, (tx) => deleteProjectIn(tx, subject.projectId));
			if (!done.ok) throw new DeleteBlockedError("project", done.blockers);
			recordAllowed(actor, "destroy", { type: "project", id: subject.projectId }, { resourceName: done.name ?? subject.projectName });
			await removeStateCopies(done.stateKeys);
			return {
				status: "deleted",
				projectName: done.name ?? subject.projectName,
				approvalId: null,
				digestPrefix: projectDeleteDigest(subject, []).slice(0, 8),
			};
		}
		case "approval": {
			const { outcome, stateKeys } = await deleteUnderApproval(actor, subject, reason, projectDeleteDigest(subject, []));
			if (outcome.status === "deleted") {
				recordAllowed(actor, "destroy", { type: "project", id: subject.projectId }, { resourceName: outcome.projectName });
				await removeStateCopies(stateKeys);
			}
			return outcome;
		}
	}
}

/** The live (pending or approved) project-delete approvals `actor`'s own credential asked for on a project. */
function ownLiveDelete(actor: Actor, projectId: string) {
	return and(
		eq(applyApprovals.project_id, projectId),
		eq(applyApprovals.operation, "delete_project"),
		eq(applyApprovals.requester_user_id, actor.userId),
		eq(applyApprovals.requester_credential, actor.credential),
		sql`coalesce(${applyApprovals.requester_credential_ref}, '') = ${actor.credentialRef ?? ""}`,
		inArray(applyApprovals.status, ["pending", "approved"]),
	);
}

/**
 * The approval path of a project delete, in one transaction: the caller's own approval of exactly
 * this project (as `digest` names it) is consumed and the project deleted when a person approved it;
 * otherwise the pending request is recorded (or the live one returned) and nothing is deleted.
 * `stateKeys` are the state objects a delete orphaned, removed by the caller after the commit.
 */
async function deleteUnderApproval(
	actor: Actor,
	subject: ProjectDeleteSubject,
	reason: string | null,
	digest: string,
): Promise<UnderApproval> {
	const enterprise = await enterpriseAgentPolicy();
	return getServiceDb().transaction(async (tx): Promise<UnderApproval> => {
		const policy = await readAgentPolicy(tx, actor.orgId);
		// An agent's OAuth client outside the org's allow-list may not ask (enterprise-policy.ts).
		if (enterprise && actor.credential === "agent_oauth") {
			const refused = await enterprise.oauthClientRefusal(actor.orgId, policy, actor.credentialRef ?? null);
			if (refused) throw new ApprovalError("not_permitted", refused);
		}
		// A live request past its expiry no longer holds the slot; one bound to another identity of the
		// project (a rename, a blocker since cleared) is void now. Both are the request.ts rules.
		await tx
			.update(applyApprovals)
			.set({ status: "expired", updated_at: sql`now()` })
			.where(and(ownLiveDelete(actor, subject.projectId), lte(applyApprovals.expires_at, sql`now()`)));
		await tx
			.update(applyApprovals)
			.set({ status: "superseded", updated_at: sql`now()` })
			.where(
				and(
					eq(applyApprovals.project_id, subject.projectId),
					eq(applyApprovals.operation, "delete_project"),
					inArray(applyApprovals.status, ["pending", "approved"]),
					ne(applyApprovals.plan_sha256, digest),
				),
			);

		const [live] = await tx.select().from(applyApprovals).where(ownLiveDelete(actor, subject.projectId)).limit(1).for("update");
		if (live?.status === "approved") {
			const approverRefusal =
				enterprise && live.approver_user_id
					? await enterprise.approverRefusal(actor.orgId, policy, live.requester_user_id, live.approver_user_id)
					: null;
			if (approverRefusal) {
				throw new ApprovalError(
					"not_permitted",
					`${approverRefusal} That approval was approved by the person it was requested for. Request a new one.`,
				);
			}
			return consumeAndDelete(tx, subject, live);
		}
		if (live) return { outcome: { status: "approval_required", approval: await viewOf(tx, live) }, stateKeys: [] };

		const [created] = await tx
			.insert(applyApprovals)
			.values({
				org_id: actor.orgId,
				project_id: subject.projectId,
				project_name: subject.projectName,
				environment_id: null,
				operation: "delete_project",
				plan_job_id: null,
				plan_sha256: digest,
				requester_user_id: actor.userId,
				requester_credential: actor.credential,
				requester_credential_ref: actor.credentialRef ?? null,
				reason,
				expires_at: sql`now() + make_interval(mins => ${policy.approvalTtlMinutes})`,
			})
			.returning();
		if (!created) throw new Error("apply_approvals: the project-delete request was not readable after insert");
		raiseApprovalWaiting({
			orgId: actor.orgId,
			kind: "apply",
			id: created.id,
			title: `Approval needed to delete project ${subject.projectName}`,
			summary: reason ?? undefined,
			projectId: subject.projectId,
		});
		return { outcome: { status: "approval_required", approval: await viewOf(tx, created) }, stateKeys: [] };
	});
}

/** What the approval path answered, with the state objects a delete under it orphaned. */
interface UnderApproval {
	outcome: ProjectDeleteRequestOutcome;
	stateKeys: string[];
}

/**
 * Consumes approved project-delete approval `approval` with a compare-and-set (approved, unused,
 * unexpired) and deletes the project under it, in transaction `tx`. A blocker that appeared since is
 * refused by `deleteProjectIn`, and the throw rolls the consume back with it.
 */
async function consumeAndDelete(tx: Tx, subject: ProjectDeleteSubject, approval: ApplyApproval): Promise<UnderApproval> {
	if (!approval.approver_user_id) throw new Error("apply_approvals: an approved project delete names no approver");
	const consumed = await tx
		.update(applyApprovals)
		.set({ status: "consumed", consumed_at: sql`now()`, updated_at: sql`now()` })
		.where(
			and(
				eq(applyApprovals.id, approval.id),
				eq(applyApprovals.status, "approved"),
				isNull(applyApprovals.consumed_at),
				gt(applyApprovals.expires_at, sql`now()`),
			),
		)
		.returning({ id: applyApprovals.id });
	if (consumed.length === 0) {
		throw new ApprovalError("not_pending", "That approval expired or was already used. Request the delete again.");
	}
	const done = await deleteProjectIn(tx, subject.projectId);
	if (!done.ok) throw new DeleteBlockedError("project", done.blockers);
	return {
		outcome: {
			status: "deleted",
			projectName: done.name ?? subject.projectName,
			approvalId: approval.id,
			digestPrefix: approval.plan_sha256.slice(0, 8),
		},
		stateKeys: done.stateKeys,
	};
}
