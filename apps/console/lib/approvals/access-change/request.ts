// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Recording an access change request (EDN-P1, #8737): the one call behind `deps.requestChange` of the
// identity MCP tools (lib/ai/mcp/identity/served.ts). It never changes a setting; it records what a
// person will be asked to approve.

import { and, count, eq, lte, sql } from "drizzle-orm";
import { raiseApprovalWaiting, resolveApprovalWaiting } from "@/lib/alerts/approval-alerts";
import type { AccessFeature } from "@/lib/ai/mcp/identity/contract";
import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { accessChangeRequests } from "@/lib/db/schema";
import type { AccessChangeRow } from "@/lib/db/schema/access-change";
import type { Executor } from "../binding";
import { readAgentPolicy } from "../context";
import { enterpriseAgentPolicy } from "../enterprise-policy";
import { changeDigest, secretFieldPaths } from "./change";
import type { AccessChangeFamilies } from "./family";
import { AccessChangeError } from "./refusal";
import { ACCESS_FEATURE_LABEL } from "./vocabulary";

/** How long a request waits for a decision: seven days. */
export const ACCESS_CHANGE_TTL_DAYS = 7;

/**
 * The most requests one org may have waiting at once. The approvals inbox merges every waiting access
 * change into its expiry-ordered tabs (lib/queries/approvals-inbox.ts), so this bounds that merge, and
 * it keeps an agent in a loop from burying the people who decide.
 */
export const ACCESS_CHANGE_PENDING_MAX = 25;

/** The longest requester note kept, as the tool's own schema caps it. */
const MAX_REASON_LENGTH = 500;

/** The longest summary kept (`access_change_requests_summary_length`). */
const MAX_SUMMARY_LENGTH = 500;

/** What is asked for: one change to one setting. */
export interface AccessChangeRequestInput {
	feature: AccessFeature;
	tool: string;
	summary: string;
	/** The setting's write input. Validated here by the feature's own schema. */
	change: unknown;
	reason: string | null;
	/** The caller's key, already prefixed by its surface. */
	idempotencyKey: string;
}

/** What recording answered: the request, and whether this call created it. */
export interface RecordedAccessChange {
	request: AccessChangeRow;
	created: boolean;
}

/** The refusal for a setting no write path is registered for (./families). */
export function unavailable(): AccessChangeError {
	return new AccessChangeError(
		"approval_unavailable",
		"Changing this setting from an agent needs a person's approval, and this server cannot apply one yet. Make the change in the console.",
	);
}

/** The credential kinds that are agents: the org's agent policy binds these. */
const AGENT_CREDENTIALS = new Set(["agent_oauth", "agent_in_app"]);

/**
 * The person behind `actor`, without the credential's scope ceiling. A request changes nothing, and the
 * tool already needed the `apply` scope to make it; what is asked here is whether the PERSON holds the
 * access-settings bar, so an agent of someone who could never approve this cannot fill the queue.
 */
function personOf(actor: Actor): Actor {
	return { userId: actor.userId, orgId: actor.orgId, credential: actor.credential, entitlements: actor.entitlements };
}

/**
 * Records a pending access change for `actor`, or returns the request the same person already made
 * with the same key, whatever its status — a repeated call is the same request. Runs in `db`, which
 * the caller opens in the actor's tenancy scope.
 *
 * Refused (an {@link AccessChangeError}) when no write path is registered for the feature, when the
 * change is not the feature's write input or names a secret, in a personal workspace, when the person
 * lacks `member:manage_members`, when the org's agent policy turns agent access off (or, enterprise,
 * leaves the OAuth client off its allow-list), and when the org already has
 * {@link ACCESS_CHANGE_PENDING_MAX} requests waiting.
 */
export async function requestAccessChange(
	db: Executor,
	actor: Actor,
	input: AccessChangeRequestInput,
	families: AccessChangeFamilies,
): Promise<RecordedAccessChange> {
	const family = families(input.feature);
	if (!family) throw unavailable();

	// A repeated key answers with its request before anything else is asked: it is the same request.
	const existing = await findByKey(db, actor, input.idempotencyKey);
	if (existing) return { request: existing, created: false };

	const parsed = family.parse(input.change);
	if (!parsed.ok) throw new AccessChangeError("invalid_change", `The change is not valid: ${parsed.message}`);
	const secrets = secretFieldPaths(parsed.value);
	if (secrets.length > 0) {
		throw new AccessChangeError(
			"secret_in_change",
			`A change request cannot carry a secret (${secrets.join(", ")}). Create or rotate it in the console.`,
		);
	}
	if (actor.orgId === actor.userId) {
		throw new AccessChangeError("not_permitted", "A personal workspace has no access settings.");
	}
	const allowed = await getPdp().can(personOf(actor), "manage_members", { type: "member" });
	if (!allowed.allowed) {
		throw new AccessChangeError("not_permitted", "You may not change this organization's access settings.");
	}
	const policy = await readAgentPolicy(db, actor.orgId);
	if (AGENT_CREDENTIALS.has(actor.credential) && !policy.agentAccessEnabled) {
		throw new AccessChangeError("not_permitted", "Agent access is turned off for this organization.");
	}
	const enterprise = await enterpriseAgentPolicy();
	if (enterprise && actor.credential === "agent_oauth") {
		const refusal = await enterprise.oauthClientRefusal(actor.orgId, policy, actor.credentialRef ?? null);
		if (refusal) throw new AccessChangeError("not_permitted", refusal);
	}

	// A waiting request past its expiry no longer waits.
	const lapsed = await db
		.update(accessChangeRequests)
		.set({ status: "expired", updated_at: sql`now()` })
		.where(
			and(
				eq(accessChangeRequests.org_id, actor.orgId),
				eq(accessChangeRequests.status, "pending"),
				lte(accessChangeRequests.expires_at, sql`now()`),
			),
		)
		.returning({ id: accessChangeRequests.id });
	for (const row of lapsed) resolveApprovalWaiting(actor.orgId, "access_change", row.id, "expired");
	const [waiting] = await db
		.select({ n: count() })
		.from(accessChangeRequests)
		.where(and(eq(accessChangeRequests.org_id, actor.orgId), eq(accessChangeRequests.status, "pending")));
	if (Number(waiting?.n ?? 0) >= ACCESS_CHANGE_PENDING_MAX) {
		throw new AccessChangeError(
			"too_many_pending",
			`This organization already has ${ACCESS_CHANGE_PENDING_MAX} access changes waiting for a decision. Ask a person to decide them first.`,
		);
	}

	const inserted = await db
		.insert(accessChangeRequests)
		.values({
			org_id: actor.orgId,
			feature: input.feature,
			tool: input.tool,
			summary: input.summary.trim().slice(0, MAX_SUMMARY_LENGTH) || ACCESS_FEATURE_LABEL[input.feature],
			change: parsed.value,
			change_sha256: changeDigest(input.feature, parsed.value),
			reason: input.reason?.trim().slice(0, MAX_REASON_LENGTH) || null,
			idempotency_key: input.idempotencyKey,
			requester_user_id: actor.userId,
			requester_credential: actor.credential,
			requester_credential_ref: actor.credentialRef ?? null,
			expires_at: sql`now() + make_interval(days => ${ACCESS_CHANGE_TTL_DAYS})`,
		})
		.onConflictDoNothing()
		.returning();
	const [created] = inserted;
	if (created) {
		// "Waiting on a person" (lib/alerts/approval-alerts.ts): an agent asked to change who can enter.
		raiseApprovalWaiting({
			orgId: actor.orgId,
			kind: "access_change",
			id: created.id,
			title: `Approval needed: ${created.summary}`,
			summary: created.reason ?? undefined,
		});
		return { request: created, created: true };
	}
	// A concurrent call with the same key won the insert: answer with its request.
	const raced = await findByKey(db, actor, input.idempotencyKey);
	if (!raced) throw new Error("access_change_requests: the requested change was not readable after insert");
	return { request: raced, created: false };
}

/** The request `actor`'s person made in its org with `key`, or null. */
async function findByKey(db: Executor, actor: Actor, key: string): Promise<AccessChangeRow | null> {
	const [row] = await db
		.select()
		.from(accessChangeRequests)
		.where(
			and(
				eq(accessChangeRequests.org_id, actor.orgId),
				eq(accessChangeRequests.requester_user_id, actor.userId),
				eq(accessChangeRequests.idempotency_key, key),
			),
		)
		.limit(1);
	return row ?? null;
}
