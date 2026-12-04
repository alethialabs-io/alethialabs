// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet, authorizeRead } from "@/lib/authz/guard";
import {
	type AuditStreamDestinationView,
	listAuditStreamDestinations,
} from "@/lib/audit-stream/destinations";
import { query } from "@/lib/rpc/base";
import {
	AUDIT_STREAM_MAX_DESTINATIONS,
	type EgressIps,
	privateDestinationsAllowed,
	readEgressIps,
} from "@/lib/validations/audit-stream";

// THE READS FOR audit-log streaming (EDN-E8): destinations and their delivery state.
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`);
// the destination list's only predicate is `org_id = actor.orgId`, and no input names an org or a row.
//
// The plan gate (the `auditStream` entitlement) is not a refusal of these reads: the bootstrap
// carries it, and the page renders the upsell. A lapsed organization still sees the destinations it
// streams to (they keep streaming, Q20/Q36).

/** What the destination page needs besides the list. */
export interface AuditStreamBootstrap {
	/** The `auditStream` entitlement: whether destinations can be created, edited or resumed. */
	entitled: boolean;
	/** Non-throwing `member:manage_members` check: whether the caller may change destinations. */
	canManage: boolean;
	/** At most this many destinations per organization. */
	maxDestinations: number;
	/** Whether this self-managed instance allows destinations on private addresses. */
	privateDestinationsAllowed: boolean;
	/** The published egress addresses deliveries leave from (`GET /api/meta/egress-ips`). */
	egress: EgressIps;
}

/** The bootstrap: the entitlement, the manage decision and the instance's delivery settings. `member:view`. */
export async function readAuditStreamBootstrap(): Promise<AuditStreamBootstrap> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const decision = await getPdp().can(actor, "manage_members", { type: "member" });
	return {
		entitled: getEntitlements(actor).auditStream,
		canManage: decision.allowed,
		maxDestinations: AUDIT_STREAM_MAX_DESTINATIONS,
		privateDestinationsAllowed: privateDestinationsAllowed(),
		egress: readEgressIps(),
	};
}

/**
 * The addressed organization's destinations, oldest first, with their delivery state. Never a
 * secret. `member:manage_members`: a destination's URL can carry a token, so only the people who may
 * change destinations see them.
 */
export async function readAuditStreamDestinations(): Promise<AuditStreamDestinationView[]> {
	const actor = await authorizeRead("manage_members", { type: "member" });
	return listAuditStreamDestinations(actor.orgId);
}

/** The audit-stream read router. */
export const auditStreamRouter = {
	bootstrap: query.handler(() => readAuditStreamBootstrap()),
	destinations: query.handler(() => readAuditStreamDestinations()),
};
