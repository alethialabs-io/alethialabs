// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A person's connected agents in one org (AGT-L2, gap G8's read and revoke halves): the live
// `agent_oauth_grants` rows, shown through the agent-app catalogue, and disconnecting one.
//
// ONLY THE PERSON'S OWN. Every read and write here names `user_id` AND `org_id`, and runs in the
// person's scoped transaction, where the grants' row security (programmables.sql, `owner_only`)
// requires both again. Seeing or disconnecting a teammate's connections is a later decision (O2).
//
// DISCONNECTING keeps the grant row (with `revoked_at`) for the audit trail, deletes the client's
// access and refresh tokens for this person, and empties the scopes of their Better Auth consent rows
// for that app that no live grant stands behind, so the next authorization from that app returns to
// the consent screen instead of being answered from the old consent. The authorize step also narrows
// those rows to the live grant on its own (lib/auth/agent-consent-alignment.ts). It also voids the
// requests the app left waiting for the person (`voidRequestsOfDisconnectedAgent`), so a disconnect is
// the answer to a burst of bad requests from one misbehaving agent (approvals final design §1).

import { resolveApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { and, desc, eq, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import { type AgentAppIdentity, agentAppIdentity } from "@/lib/agents/catalog";
import type { AgentScope } from "@/lib/approvals/types";
import type { Tx } from "@/lib/db";
import { getServiceDb } from "@/lib/db";
import {
	accessChangeRequests,
	agentOauthGrants,
	applyApprovals,
	oauthAccessToken,
	oauthClient,
	oauthConsent,
	oauthRefreshToken,
} from "@/lib/db/schema";
import { APPLY_APPROVAL_EVENTS } from "@/lib/state-machines/apply-approval";

/** One connected agent, as the connected-agents board shows it. */
export interface ConnectedAgent {
	grantId: string;
	clientId: string;
	identity: AgentAppIdentity;
	/** Whether the client arrived through its own published metadata document (CIMD). */
	verified: boolean;
	scopes: AgentScope[];
	/** null means every project in the org. */
	projectIds: string[] | null;
	connectedAt: string;
}

/** The person's live grants in `orgId`, newest first, in `db` opened in their scope. */
export async function listConnectedAgents(db: Tx, orgId: string, userId: string): Promise<ConnectedAgent[]> {
	const rows = await db
		.select({
			id: agentOauthGrants.id,
			client_id: agentOauthGrants.client_id,
			scopes: agentOauthGrants.scopes,
			project_ids: agentOauthGrants.project_ids,
			created_at: agentOauthGrants.created_at,
		})
		.from(agentOauthGrants)
		.where(and(eq(agentOauthGrants.org_id, orgId), eq(agentOauthGrants.user_id, userId), isNull(agentOauthGrants.revoked_at)))
		.orderBy(desc(agentOauthGrants.created_at));
	if (rows.length === 0) return [];
	const clients = await getServiceDb()
		.select({ clientId: oauthClient.clientId, name: oauthClient.name, icon: oauthClient.icon, discovery: oauthClient.clientDiscoveryId })
		.from(oauthClient)
		.where(inArray(oauthClient.clientId, [...new Set(rows.map((r) => r.client_id))]));
	const byId = new Map(clients.map((c) => [c.clientId, c]));
	return rows.map((r) => {
		const client = byId.get(r.client_id);
		return {
			grantId: r.id,
			clientId: r.client_id,
			identity: agentAppIdentity({ clientId: r.client_id, name: client?.name ?? null, icon: client?.icon ?? null }),
			verified: !!client?.discovery,
			scopes: r.scopes,
			projectIds: r.project_ids,
			connectedAt: r.created_at.toISOString(),
		};
	});
}

/**
 * Voids what a disconnected agent left waiting (2026-12-26, approvals final design §9 item 9): every
 * LIVE apply approval (pending, or approved and not yet used) and every pending access change that
 * app requested for this person in this org, unless another live grant of the same app for the same
 * person in the org still stands (then the agent is still connected and its requests stay). Voiding
 * is the machine's `expire` (lib/state-machines/apply-approval.ts): `expires_at` is pulled back to
 * now, so every reader — the list, the decision, the gate that consumes an approval — already reads
 * the row as expired with no new status and no migration. A disconnected app's requests end with it.
 *
 * Runs in `db`, the person's scoped transaction, so it commits or rolls back with the revoke itself;
 * both tables are org-bounded under row security, and every statement names the org again.
 */
async function voidRequestsOfDisconnectedAgent(db: Tx, orgId: string, userId: string, clientId: string): Promise<void> {
	const [stillLive] = await db
		.select({ id: agentOauthGrants.id })
		.from(agentOauthGrants)
		.where(
			and(
				eq(agentOauthGrants.org_id, orgId),
				eq(agentOauthGrants.user_id, userId),
				eq(agentOauthGrants.client_id, clientId),
				isNull(agentOauthGrants.revoked_at),
			),
		)
		.limit(1);
	if (stillLive) return;
	// `expires_at > created_at` is a table check, so a request created in this very millisecond keeps
	// one millisecond of window, already in the past by the time anyone reads it.
	const voidedApprovals = await db
		.update(applyApprovals)
		.set({
			status: APPLY_APPROVAL_EVENTS.expire.to,
			expires_at: sql`greatest(now(), ${applyApprovals.created_at} + interval '1 millisecond')`,
			updated_at: sql`now()`,
		})
		.where(
			and(
				inArray(applyApprovals.status, [...APPLY_APPROVAL_EVENTS.expire.from]),
				eq(applyApprovals.org_id, orgId),
				eq(applyApprovals.requester_user_id, userId),
				eq(applyApprovals.requester_credential, "agent_oauth"),
				eq(applyApprovals.requester_credential_ref, clientId),
			),
		)
		.returning({ id: applyApprovals.id });
	const voidedChanges = await db
		.update(accessChangeRequests)
		.set({
			status: "expired",
			expires_at: sql`greatest(now(), ${accessChangeRequests.created_at} + interval '1 millisecond')`,
			updated_at: sql`now()`,
		})
		.where(
			and(
				eq(accessChangeRequests.status, "pending"),
				eq(accessChangeRequests.org_id, orgId),
				eq(accessChangeRequests.requester_user_id, userId),
				eq(accessChangeRequests.requester_credential, "agent_oauth"),
				eq(accessChangeRequests.requester_credential_ref, clientId),
			),
		)
		.returning({ id: accessChangeRequests.id });
	// Nobody is waiting on a request that ended: its "Waiting on a person" alert resolves as expired.
	for (const { id } of voidedApprovals) resolveApprovalWaiting(orgId, "apply", id, "expired");
	for (const { id } of voidedChanges) resolveApprovalWaiting(orgId, "access_change", id, "expired");
}

/**
 * Disconnects the person's grant `grantId` in `orgId` (see the header), and voids the requests the
 * app left waiting for them ({@link voidRequestsOfDisconnectedAgent}). Returns the client id it was
 * for, or null when there is no such live grant of theirs — another person's grant, another org's,
 * and an already-disconnected one all read the same.
 */
export async function revokeAgentGrant(db: Tx, orgId: string, userId: string, grantId: string): Promise<string | null> {
	const [revoked] = await db
		.update(agentOauthGrants)
		.set({ revoked_at: sql`now()`, updated_at: sql`now()` })
		.where(
			and(
				eq(agentOauthGrants.id, grantId),
				eq(agentOauthGrants.org_id, orgId),
				eq(agentOauthGrants.user_id, userId),
				isNull(agentOauthGrants.revoked_at),
			),
		)
		.returning({ client_id: agentOauthGrants.client_id, consent_id: agentOauthGrants.consent_id });
	if (!revoked) return null;
	await voidRequestsOfDisconnectedAgent(db, orgId, userId, revoked.client_id);
	const service = getServiceDb();
	await service.transaction(async (tx) => {
		// Access tokens first: they reference refresh tokens.
		await tx
			.delete(oauthAccessToken)
			.where(and(eq(oauthAccessToken.clientId, revoked.client_id), eq(oauthAccessToken.userId, userId)));
		await tx
			.delete(oauthRefreshToken)
			.where(and(eq(oauthRefreshToken.clientId, revoked.client_id), eq(oauthRefreshToken.userId, userId)));
		// Every consent row of this person for the client that no live grant stands behind — the
		// revoked grant's own, and any other row the provider holds for the pair — so the provider
		// cannot answer the next authorization from a row this one left behind.
		//
		// The grant just revoked is excluded by id, not by its `revoked_at`: that write is in the
		// caller's transaction, which has not committed, and this service transaction cannot see it.
		// Without the exclusion the revoked grant still reads live here and its own row is skipped.
		await tx
			.update(oauthConsent)
			.set({ scopes: [], updatedAt: sql`now()` })
			.where(
				and(
					eq(oauthConsent.clientId, revoked.client_id),
					eq(oauthConsent.userId, userId),
					notExists(
						tx
							.select({ id: agentOauthGrants.id })
							.from(agentOauthGrants)
							.where(and(eq(agentOauthGrants.consent_id, oauthConsent.id), isNull(agentOauthGrants.revoked_at), ne(agentOauthGrants.id, grantId))),
					),
				),
			);
	});
	return revoked.client_id;
}
