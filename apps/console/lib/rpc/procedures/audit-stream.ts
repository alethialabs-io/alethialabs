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
import { deploymentMode } from "@/lib/billing/config";
import { editionState } from "@/lib/enterprise";
import { issuerUrl, oidcIssuerConfigured } from "@/lib/oidc/issuer";
import { query } from "@/lib/rpc/base";
import {
	AUDIT_STREAM_AWS_AUDIENCE,
	AUDIT_STREAM_MAX_DESTINATIONS,
	auditStreamSubject,
	type EgressIps,
	privateDestinationsAllowed,
	readEgressIps,
} from "@/lib/validations/audit-stream";

// THE READS FOR audit-log streaming (EDN-E8): destinations and their delivery state.
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`);
// the destination list's only predicate is `org_id = actor.orgId`, the bootstrap's S3 subject names
// `actor.orgId`, and no input names an org or a row.
//
// The plan gate (the `auditStream` entitlement) is not a refusal of these reads: the bootstrap
// carries it, and the page renders the upsell. A lapsed organization still sees the destinations it
// streams to (they keep streaming, Q20/Q36).

/**
 * What an S3 destination's role must trust, so the console can show the exact IAM identity provider
 * and trust policy (#8655 Q2). Nothing here is secret: the issuer and its keys are public, and the
 * subject names the organization, which the trust policy must pin.
 */
export interface AuditStreamS3Trust {
	/** This instance's OIDC issuer URL, or null when it has none (an S3 destination is then refused on save). */
	issuer: string | null;
	/** The token audience AWS STS checks (`sts.amazonaws.com`). */
	audience: string;
	/** The addressed organization's stream subject, `alethia:audit-stream:org:<org id>`. */
	subject: string;
}

/**
 * Which kind of instance answers, for the empty state and the delivery-address card: the hosted
 * service, a self-managed instance running the enterprise build, or a community build, where
 * streaming cannot be bought at all.
 */
export type AuditStreamInstance = "hosted" | "self-managed" | "community";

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
	/** What an S3 destination's IAM role must trust, for this organization. */
	s3Trust: AuditStreamS3Trust;
	/** The kind of instance answering. */
	instance: AuditStreamInstance;
}

/** The kind of instance answering: hosted, or self-managed with or without the enterprise build. */
function instanceKind(): AuditStreamInstance {
	if (deploymentMode() === "hosted") return "hosted";
	return editionState().kind === "community" ? "community" : "self-managed";
}

/**
 * The bootstrap: the entitlement, the manage decision, the instance's delivery settings and the S3
 * trust values for the addressed organization. `member:view`.
 */
export async function readAuditStreamBootstrap(): Promise<AuditStreamBootstrap> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const decision = await getPdp().can(actor, "manage_members", { type: "member" });
	return {
		entitled: getEntitlements(actor).auditStream,
		canManage: decision.allowed,
		maxDestinations: AUDIT_STREAM_MAX_DESTINATIONS,
		privateDestinationsAllowed: privateDestinationsAllowed(),
		egress: readEgressIps(),
		s3Trust: {
			issuer: oidcIssuerConfigured() ? issuerUrl() : null,
			audience: AUDIT_STREAM_AWS_AUDIENCE,
			subject: auditStreamSubject(actor.orgId),
		},
		instance: instanceKind(),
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
