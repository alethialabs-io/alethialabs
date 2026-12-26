// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// A RELEASE ASKED FOR OUTSIDE THE CONSOLE (CON-L14 PR 5, #6927): the CLI (`alethia project env
// release`, app/api/cli/projects/[id]/release) and the MCP `request_release` tool. Both call
// `requestRelease` below; the release itself is `releaseEnvironment` (./release.ts), the same function
// the console's dialog runs, so the gates, the CAS, the Activity row and the bundle check are one code
// path whatever the caller.
//
// WHO WAITS FOR A PERSON is decided in ONE place: the release row of the approvals table
// (`applyRequirement` → `releaseRequirement`, lib/approvals/policy.ts), founder ruling 2026-12-04:
//
//   · a person's own CLI login (`cli_session`) releases DIRECTLY, under the console's gates;
//   · an agent (MCP OAuth, the in-product agent, or a CLI request marked as made for one) and a
//     service token get `approval_required`: a pending `release` approval a person approves in the
//     console, bound to the environment's last state-writing job (`plan_job_id`) and the handover
//     bundle's digest (`plan_sha256`, lib/approvals/binding.ts). Calling again once it is approved
//     consumes it and releases, with the APPROVER recorded as `released_by`.
//
// Before any of that: `project:release` on the project (owners by default, grantable through custom
// roles; a scope-limited credential also needs the `destroy` scope, lib/authz/scope-ceiling.ts), the
// project in the caller's org, the typed `project/environment`, a reason, and an environment that can
// be released at all (`releaseRefusal`).

import { and, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { raiseApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { getPdp } from "@/lib/authz";
import { recordActivity } from "@/lib/authz/activity";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { lastStateWritingJob } from "@/lib/approvals/binding";
import { readAgentPolicy, readEnvironment } from "@/lib/approvals/context";
import { enterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import { applyRequirement, policyRefusalMessage } from "@/lib/approvals/policy";
import { type ApprovalView, viewOf } from "@/lib/approvals/read";
import { ApprovalError } from "@/lib/approvals/refusal";
import { MAX_REASON_LENGTH } from "@/lib/approvals/request";
import { getServiceDb, type Tx } from "@/lib/db";
import { applyApprovals, projects } from "@/lib/db/schema";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import {
	buildHandover,
	type Handover,
	readReleaseSubject,
	ReleaseRefusedError,
	type ReleaseSubject,
	releaseEnvironment,
	releaseRef,
	releaseRefusal,
} from "./release";

/** What a caller outside the console sends to release an environment. */
export interface ReleaseCall {
	projectId: string;
	environmentId: string;
	/** The typed `project/environment`. */
	confirmRef: string;
	/** Why, recorded in Activity (1–500 characters). */
	reason: string;
	/**
	 * The digest of the handover bundle the caller downloaded. Null when the caller never holds the
	 * bytes (an MCP agent): the bundle as built now is bound instead, and the person approving it is
	 * the one shown its digest and offered the download.
	 */
	bundleSha256: string | null;
}

/** What a release call answered. */
export type ReleaseOutcome =
	| {
			status: "released";
			resources: number;
			bundleSha256: string;
			/** The approval the release ran under; null for a person's own release. */
			approvalId: string | null;
	  }
	| {
			status: "approval_required";
			/** The pending approval a person decides in the console. */
			approval: ApprovalView;
			bundleSha256: string;
	  };

/**
 * The environment `projectId`/`environmentId` for `actor`, after the org binding and the PDP: refused
 * `not_found` when the project is not in the actor's org or the environment not in the project, and
 * with a {@link ForbiddenError} when the actor lacks `project:release` there.
 *
 * The org predicate comes FIRST: an org-wide grant matches any project id, so asking the PDP about a
 * project of another org would answer for something this org does not own (lib/promotions/org-binding.ts).
 */
export async function releaseSubjectFor(actor: Actor, projectId: string, environmentId: string): Promise<ReleaseSubject> {
	const db = getServiceDb();
	const [project] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId)))
		.limit(1);
	if (!project) throw new ApprovalError("not_found", "That environment was not found in this organization.");
	const decision = await getPdp().can(actor, "release", { type: "project", id: projectId });
	if (!decision.allowed) {
		throw new ForbiddenError("release", { type: "project", id: projectId }, "project:release");
	}
	const subject = await readReleaseSubject(db, projectId, environmentId);
	if (!subject) throw new ApprovalError("not_found", "That environment was not found in this organization.");
	return subject;
}

/**
 * The handover bundle of an environment for `actor` (the CLI's download, before it releases). Needs
 * `project:release`, as the console's download does, because the state can hold secrets; recorded in
 * Activity as `download_handover`. A RELEASED environment's bundle stays downloadable; one that cannot
 * be released for another reason (a job in flight, destroyed, a shared placement) is refused.
 */
export async function downloadHandoverFor(
	actor: Actor,
	projectId: string,
	environmentId: string,
): Promise<{ subject: ReleaseSubject; handover: Handover }> {
	const subject = await releaseSubjectFor(actor, projectId, environmentId);
	if (subject.status !== "RELEASED") {
		const refusal = releaseRefusal(subject);
		if (refusal) throw new ReleaseRefusedError("conflict", refusal);
	}
	const handover = await buildHandover(subject);
	recordActivity(actor, "download_handover", { type: "project", id: subject.projectId }, {
		resourceName: releaseRef(subject),
	});
	return { subject, handover };
}

/**
 * Releases an environment for a caller outside the console, or records the approval it waits for.
 * See the header for who waits. Throws an {@link ApprovalError}, a {@link ForbiddenError} or a
 * {@link ReleaseRefusedError} for a refusal; each edge answers those in its own shape.
 */
export async function requestRelease(actor: Actor, call: ReleaseCall): Promise<ReleaseOutcome> {
	const subject = await releaseSubjectFor(actor, call.projectId, call.environmentId);
	if (call.confirmRef.trim() !== releaseRef(subject)) {
		throw new ApprovalError("confirmation_mismatch", `Type ${releaseRef(subject)} to release it.`);
	}
	const reason = call.reason.trim();
	if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) {
		// Each edge validates the reason with its own schema first; reaching here is a caller's bug.
		throw new Error(`A release needs a reason of 1 to ${MAX_REASON_LENGTH} characters.`);
	}
	const refusal = releaseRefusal(subject);
	if (refusal) throw new ReleaseRefusedError("conflict", refusal);

	// The bundle as it would be handed over now. A caller that downloaded one must hold this digest.
	const current = (await buildHandover(subject)).bundle.sha256;
	if (call.bundleSha256 !== null && call.bundleSha256 !== current) {
		throw new ReleaseRefusedError(
			"stale_bundle",
			"The environment's state changed since you downloaded the handover bundle. Download it again, then release.",
		);
	}

	const db = getServiceDb();
	const environment = await readEnvironment(db, subject.projectId, subject.environmentId);
	if (!environment) throw new ApprovalError("not_found", "That environment was not found in this organization.");
	const policy = await readAgentPolicy(db, actor.orgId);
	// THE DECISION POINT: whether this credential releases now or waits for a person.
	const requirement = applyRequirement({
		credential: actor.credential,
		operation: "release",
		stage: environment.stage,
		policy,
		tokenAutoApprovesEnvironment: false,
		onBehalfOfAgent: actor.onBehalfOfAgent === true,
	});
	switch (requirement.kind) {
		case "refused":
			throw new ApprovalError("not_permitted", policyRefusalMessage(requirement.reason, "release"));
		case "none":
		case "automatic": {
			// A person's own release: no approval, the person is `released_by`.
			const done = await db.transaction((tx) =>
				releaseEnvironment(tx, actor, subject, { reason, bundleSha256: current, approvalId: null }, actor.userId),
			);
			return { status: "released", resources: done.resources, bundleSha256: current, approvalId: null };
		}
		case "approval":
			return releaseUnderApproval(actor, subject, reason, current);
	}
}

/** The live (pending or approved) release approvals `actor`'s own credential asked for on an environment. */
function ownLiveRelease(actor: Actor, environmentId: string) {
	return and(
		eq(applyApprovals.environment_id, environmentId),
		eq(applyApprovals.operation, "release"),
		eq(applyApprovals.requester_user_id, actor.userId),
		eq(applyApprovals.requester_credential, actor.credential),
		sql`coalesce(${applyApprovals.requester_credential_ref}, '') = ${actor.credentialRef ?? ""}`,
		inArray(applyApprovals.status, ["pending", "approved"]),
	);
}

/**
 * The approval path of a release, in one transaction: the caller's own approval of exactly this
 * state and bundle is consumed and the environment released when a person approved it; otherwise the
 * pending request is recorded (or the live one returned) and nothing is released.
 */
async function releaseUnderApproval(
	actor: Actor,
	subject: ReleaseSubject,
	reason: string,
	bundleSha256: string,
): Promise<ReleaseOutcome> {
	const enterprise = await enterpriseAgentPolicy();
	return getServiceDb().transaction(async (tx): Promise<ReleaseOutcome> => {
		const policy = await readAgentPolicy(tx, actor.orgId);
		// An agent's OAuth client outside the org's allow-list may not ask (enterprise-policy.ts).
		if (enterprise && actor.credential === "agent_oauth") {
			const refused = await enterprise.oauthClientRefusal(actor.orgId, policy, actor.credentialRef ?? null);
			if (refused) throw new ApprovalError("not_permitted", refused);
		}
		const bound = await lastStateWritingJob(tx, subject.environmentId);
		if (!bound) {
			throw new ApprovalError(
				"plan_not_approvable",
				"This environment never ran a deploy or a destroy, so there is no state for an approval to name. A person releases it from the console or with their own CLI login.",
			);
		}
		// A live request past its expiry no longer holds the slot; one bound to another state or
		// bundle is void now. Both are the request.ts rules, for a release.
		await tx
			.update(applyApprovals)
			.set({ status: "expired", updated_at: sql`now()` })
			.where(and(ownLiveRelease(actor, subject.environmentId), lte(applyApprovals.expires_at, sql`now()`)));
		await tx
			.update(applyApprovals)
			.set({ status: "superseded", updated_at: sql`now()` })
			.where(
				and(
					eq(applyApprovals.environment_id, subject.environmentId),
					eq(applyApprovals.operation, "release"),
					inArray(applyApprovals.status, ["pending", "approved"]),
					or(ne(applyApprovals.plan_job_id, bound.id), ne(applyApprovals.plan_sha256, bundleSha256)),
				),
			);

		const [live] = await tx.select().from(applyApprovals).where(ownLiveRelease(actor, subject.environmentId)).limit(1).for("update");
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
			return consumeAndRelease(tx, actor, subject, live, reason);
		}
		if (live) return { status: "approval_required", approval: await viewOf(tx, live), bundleSha256 };

		const [created] = await tx
			.insert(applyApprovals)
			.values({
				org_id: actor.orgId,
				project_id: subject.projectId,
				environment_id: subject.environmentId,
				operation: "release",
				plan_job_id: bound.id,
				plan_sha256: bundleSha256,
				requester_user_id: actor.userId,
				requester_credential: actor.credential,
				requester_credential_ref: actor.credentialRef ?? null,
				reason: reason.slice(0, MAX_REASON_LENGTH),
				expires_at: sql`now() + make_interval(mins => ${policy.approvalTtlMinutes})`,
			})
			.returning();
		if (!created) throw new Error("apply_approvals: the release request was not readable after insert");
		raiseApprovalWaiting({
			orgId: actor.orgId,
			kind: "apply",
			id: created.id,
			title: "Approval needed to release an environment",
			summary: reason || undefined,
			projectId: subject.projectId,
			environmentId: subject.environmentId,
		});
		return { status: "approval_required", approval: await viewOf(tx, created), bundleSha256 };
	});
}

/**
 * Consumes approved release approval `approval` with a compare-and-set (approved, unused, unexpired)
 * and releases the environment under it, in transaction `tx`. The person who approved is
 * `released_by`; `releaseEnvironment` re-checks the approval's digest against the bundle rebuilt now.
 */
async function consumeAndRelease(
	tx: Tx,
	actor: Actor,
	subject: ReleaseSubject,
	approval: ApplyApproval,
	reason: string,
): Promise<ReleaseOutcome> {
	if (!approval.approver_user_id) throw new Error("apply_approvals: an approved release names no approver");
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
		throw new ApprovalError("not_pending", "That approval expired or was already used. Request the release again.");
	}
	const done = await releaseEnvironment(
		tx,
		actor,
		subject,
		// The reason the person approved, not one sent with the call that consumes it.
		{ reason: approval.reason ?? reason, bundleSha256: approval.plan_sha256, approvalId: approval.id },
		approval.approver_user_id,
	);
	return { status: "released", resources: done.resources, bundleSha256: approval.plan_sha256, approvalId: approval.id };
}
