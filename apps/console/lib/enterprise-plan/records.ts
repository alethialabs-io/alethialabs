// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How an activation is read (#8081): its staff view, the snapshot an outbox row carries, and the
// state of its link. Pure, so the views and the windows are tested without a database.

import type { EnterpriseActivation, EnterpriseActivationState, enterpriseEvent } from "@/lib/db/schema/enterprise";
import type {
	EnterpriseActivationSnapshot,
	EnterpriseBillingDetails,
	EnterpriseProHandover,
} from "@/types/jsonb.types";
import { CONTRACT_GRACE_DAYS, PILOT_GRACE_DAYS, plusDays } from "./constants";

/** Where an activation's link stands at `now`. `expired` is read from the time, never written. */
export type ActivationLinkState = "usable" | "expired" | "used" | "revoked";

/** The state of `row`'s link at `now`. */
export function linkState(row: Pick<EnterpriseActivation, "state" | "linkExpiresAt">, now: Date): ActivationLinkState {
	if (row.state === "revoked") return "revoked";
	if (row.state !== "sent") return "used";
	return row.linkExpiresAt.getTime() <= now.getTime() ? "expired" : "usable";
}

/** The grace after an activation's term: 30 days for a contract, 7 for a pilot. */
export function graceDays(kind: EnterpriseActivation["kind"]): number {
	return kind === "contract" ? CONTRACT_GRACE_DAYS : PILOT_GRACE_DAYS;
}

/** When the activation's Enterprise lapses on the org's row: its term end plus its grace. */
export function planEndOf(row: Pick<EnterpriseActivation, "kind" | "termEnd">): Date | null {
	return row.termEnd ? plusDays(row.termEnd, graceDays(row.kind)) : null;
}

/** What an outbox row carries about an activation. */
export function activationSnapshot(row: EnterpriseActivation): EnterpriseActivationSnapshot {
	return {
		activationId: row.id,
		activationKind: row.kind,
		contactEmail: row.contactEmail,
		contactName: row.contactName,
		salesOwnerEmail: row.salesOwnerEmail,
		organizationId: row.organizationId,
		seats: row.seats,
		termStart: row.termStart?.toISOString() ?? null,
		termEnd: row.termEnd?.toISOString() ?? null,
		orderFormReference: row.orderFormReference,
	};
}

/**
 * The welcome email's outbox row (#8227): to the org's owners, once per activation (the dedupe key names
 * the activation, so a contract started twice, or a pilot and the contract it converts into, each
 * welcome once).
 */
export function welcomeNoticeRow(row: EnterpriseActivation, planEndsAt: Date, now: Date): typeof enterpriseEvent.$inferInsert {
	return {
		kind: "activation_welcome_notice",
		activationId: row.id,
		organizationId: row.organizationId,
		payload: {
			kind: "activation_welcome_notice",
			audience: "org_owners",
			planEndsAt: planEndsAt.toISOString(),
			...activationSnapshot(row),
		},
		dedupeKey: welcomeDedupeKey(row.id),
		createdAt: now,
	};
}

/** The dedupe key of an activation's welcome email. */
export function welcomeDedupeKey(activationId: string): string {
	return `activation:${activationId}:welcome`;
}

/** An activation as staff read it. The link itself is never part of it. */
export interface StaffActivationView {
	id: string;
	kind: EnterpriseActivation["kind"];
	state: EnterpriseActivationState;
	link: ActivationLinkState;
	linkExpiresAt: string;
	linkGeneration: number;
	leadId: string | null;
	sourceContractId: string | null;
	pilotId: string | null;
	contactEmail: string;
	contactName: string | null;
	salesOwnerEmail: string;
	organizationId: string | null;
	orgBoundBy: EnterpriseActivation["orgBoundBy"];
	seats: number;
	termStart: string | null;
	termEnd: string | null;
	/** When Enterprise lapses on the org's row: the term end plus its grace. */
	planEndsAt: string | null;
	pilotDays: number | null;
	orderForm: { reference: string; countersignedAt: string | null; bytes: number | null; sha256: string | null } | null;
	orderFormAcknowledgedAt: string | null;
	billing: EnterpriseBillingDetails | null;
	proHandover: EnterpriseProHandover | null;
	/**
	 * The staff queue's "Pro still active" item (#8227): the contract's start has come, and the org's Pro
	 * subscription has not been ended at the provider yet. An admin retries it from the staff API.
	 */
	proStillActive: boolean;
	contractId: string | null;
	activatedAt: string | null;
	startedAt: string | null;
	endedAt: string | null;
	revokedAt: string | null;
	revokedByEmail: string | null;
	createdByEmail: string;
	createdAt: string;
}

/** Whether `row` is a "Pro still active" item: a due handover the provider has not ended yet. */
export function proStillActive(row: Pick<EnterpriseActivation, "kind" | "state" | "proHandover">): boolean {
	return row.kind === "contract" && row.state === "scheduled" && row.proHandover?.state === "due" && !row.proHandover.providerEndedAt;
}

/** `d` as ISO, or null. */
function iso(d: Date | null): string | null {
	return d ? d.toISOString() : null;
}

/** A row as staff read it. */
export function toStaffActivationView(row: EnterpriseActivation, now: Date): StaffActivationView {
	return {
		id: row.id,
		kind: row.kind,
		state: row.state,
		link: linkState(row, now),
		linkExpiresAt: row.linkExpiresAt.toISOString(),
		linkGeneration: row.linkGeneration,
		leadId: row.leadId,
		sourceContractId: row.sourceContractId,
		pilotId: row.pilotId,
		contactEmail: row.contactEmail,
		contactName: row.contactName,
		salesOwnerEmail: row.salesOwnerEmail,
		organizationId: row.organizationId,
		orgBoundBy: row.orgBoundBy,
		seats: row.seats,
		termStart: iso(row.termStart),
		termEnd: iso(row.termEnd),
		planEndsAt: iso(planEndOf(row)),
		pilotDays: row.pilotDays,
		orderForm: row.orderFormReference
			? {
					reference: row.orderFormReference,
					countersignedAt: iso(row.orderFormCountersignedAt),
					bytes: row.orderFormBytes,
					sha256: row.orderFormSha256,
				}
			: null,
		orderFormAcknowledgedAt: iso(row.orderFormAcknowledgedAt),
		billing: row.billing,
		proHandover: row.proHandover,
		proStillActive: proStillActive(row),
		contractId: row.contractId,
		activatedAt: iso(row.activatedAt),
		startedAt: iso(row.startedAt),
		endedAt: iso(row.endedAt),
		revokedAt: iso(row.revokedAt),
		revokedByEmail: row.revokedByEmail,
		createdByEmail: row.createdByEmail,
		createdAt: row.createdAt.toISOString(),
	};
}
