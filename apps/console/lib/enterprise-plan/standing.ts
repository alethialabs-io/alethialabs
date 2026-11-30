// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where an organization stands with Enterprise, as the console's screens show it (#8255, the
// 2026-11-30 sign-off): the billing page's Enterprise card and contract section, and the notice bar.
//
// ONE ANSWER PER ORG, decided from its activations in this order:
//   1. a contract that is `active`: inside its term ("active"), or past it in its 30 days of grace
//      ("grace"; the org's row keeps Enterprise until the grace ends, ./plan.ts);
//   2. a contract that is `scheduled`: activated, its start still ahead ("scheduled");
//   3. a pilot that is `active`: inside its length or its 7 days of grace ("pilot");
//   4. a contract that has `ended`, the latest one: the org moved to Hobby ("ended");
//   5. otherwise "none".
// A pilot that ended returned the org to its previous plan and is "none" here: nothing is left to say.
//
// The decision is the pure `standingOf`; `readEnterpriseStanding` reads the rows it decides from. The
// tables are service-role only (lib/db/schema/enterprise.ts), so the caller decides who may see what:
// the read procedure strips the contract's private facts for a viewer without the billing permission.

import { and, desc, eq, inArray } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { enterpriseActivation } from "@/lib/db/schema";
import type { BillingPlan } from "@/lib/db/schema/enums";
import type { EnterpriseActivation } from "@/lib/db/schema/enterprise";
import { CONTRACT_GRACE_DAYS, DAY_MS, PILOT_GRACE_DAYS, plusDays } from "./constants";

/** The Pro time a contract's start left unused, credited on the first Enterprise invoice. */
export interface StandingProCredit {
	/** When the Pro subscription was ended at its provider; null while that is still pending. */
	endedAt: string | null;
	days: number;
	/** The amount in minor units, with its currency; null when no paid period was mirrored. */
	amountMinor: number | null;
	currency: string | null;
}

/** Where the org stands with Enterprise. Every instant is an ISO string. */
export type EnterpriseStanding =
	| { kind: "none" }
	| {
			kind: "pilot";
			/** "running" inside its length; "grace" in the 7 days after, features still on. */
			phase: "running" | "grace";
			startedAt: string;
			endsAt: string;
			/** When the features turn off if no contract is signed. */
			graceEndsAt: string;
			/** Day `day` of `days`, both whole days. */
			day: number;
			days: number;
			/** The plan the org is on (or returns to) beside the pilot. */
			returnsTo: BillingPlan;
			accountLead: string;
	  }
	| { kind: "scheduled"; startsAt: string; endsAt: string; seats: number; accountLead: string }
	| {
			kind: "active";
			startsAt: string;
			endsAt: string;
			seats: number;
			accountLead: string;
			/** The order form and the admin contact; null for a viewer without the billing permission. */
			contract: { orderFormReference: string | null; adminContact: { name: string | null; email: string } } | null;
			/** Null when no Pro subscription was ended at the start, or for a viewer without the permission. */
			proCredit: StandingProCredit | null;
	  }
	| {
			kind: "grace";
			/** When the term ended. */
			endedAt: string;
			/** When the org moves to Hobby. */
			hobbyAt: string;
			/** Day `day` of `days` of grace. */
			day: number;
			days: number;
			accountLead: string;
	  }
	| { kind: "ended"; hobbyAt: string; accountLead: string };

/** The activation columns the decision reads. */
export type StandingRow = Pick<
	EnterpriseActivation,
	| "kind"
	| "state"
	| "termStart"
	| "termEnd"
	| "seats"
	| "pilotDays"
	| "salesOwnerEmail"
	| "contactName"
	| "contactEmail"
	| "orderFormReference"
	| "proHandover"
	| "previousPlan"
	| "endedAt"
	| "createdAt"
>;

/** Day `n` (1-based) of a window that started at `start`, clamped to `1..days`. */
function dayOf(start: Date, now: Date, days: number): number {
	const n = Math.floor((now.getTime() - start.getTime()) / DAY_MS) + 1;
	return Math.min(Math.max(n, 1), Math.max(days, 1));
}

/** The latest row of `rows` by when it was created. */
function latest(rows: StandingRow[]): StandingRow | undefined {
	return [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
}

/** The Pro credit an active contract carries, once its handover is settled or decided. */
function creditOf(row: StandingRow): StandingProCredit | null {
	const handover = row.proHandover;
	if (!handover?.credit) return null;
	return {
		endedAt: handover.providerEndedAt ?? null,
		days: handover.credit.days,
		amountMinor: handover.credit.amountMinor,
		currency: handover.credit.currency,
	};
}

/** Where an org whose activations are `rows` stands at `now`. */
export function standingOf(rows: StandingRow[], now: Date): EnterpriseStanding {
	const contracts = rows.filter((r) => r.kind === "contract");
	const running = latest(contracts.filter((r) => r.state === "active" && r.termStart && r.termEnd));
	if (running?.termStart && running.termEnd) {
		if (now.getTime() < running.termEnd.getTime()) {
			return {
				kind: "active",
				startsAt: running.termStart.toISOString(),
				endsAt: running.termEnd.toISOString(),
				seats: running.seats,
				accountLead: running.salesOwnerEmail,
				contract: {
					orderFormReference: running.orderFormReference,
					adminContact: { name: running.contactName, email: running.contactEmail },
				},
				proCredit: creditOf(running),
			};
		}
		return {
			kind: "grace",
			endedAt: running.termEnd.toISOString(),
			hobbyAt: plusDays(running.termEnd, CONTRACT_GRACE_DAYS).toISOString(),
			day: dayOf(running.termEnd, now, CONTRACT_GRACE_DAYS),
			days: CONTRACT_GRACE_DAYS,
			accountLead: running.salesOwnerEmail,
		};
	}

	const scheduled = latest(contracts.filter((r) => r.state === "scheduled" && r.termStart && r.termEnd));
	if (scheduled?.termStart && scheduled.termEnd) {
		return {
			kind: "scheduled",
			startsAt: scheduled.termStart.toISOString(),
			endsAt: scheduled.termEnd.toISOString(),
			seats: scheduled.seats,
			accountLead: scheduled.salesOwnerEmail,
		};
	}

	const pilot = latest(rows.filter((r) => r.kind === "pilot" && r.state === "active" && r.termStart && r.termEnd));
	if (pilot?.termStart && pilot.termEnd) {
		const graceEndsAt = plusDays(pilot.termEnd, PILOT_GRACE_DAYS);
		if (now.getTime() < graceEndsAt.getTime()) {
			const days = pilot.pilotDays ?? Math.round((pilot.termEnd.getTime() - pilot.termStart.getTime()) / DAY_MS);
			return {
				kind: "pilot",
				phase: now.getTime() < pilot.termEnd.getTime() ? "running" : "grace",
				startedAt: pilot.termStart.toISOString(),
				endsAt: pilot.termEnd.toISOString(),
				graceEndsAt: graceEndsAt.toISOString(),
				day: dayOf(pilot.termStart, now, days),
				days,
				returnsTo: pilot.previousPlan?.plan ?? "community",
				accountLead: pilot.salesOwnerEmail,
			};
		}
	}

	const ended = latest(contracts.filter((r) => r.state === "ended"));
	if (ended) {
		const hobbyAt = ended.endedAt ?? (ended.termEnd ? plusDays(ended.termEnd, CONTRACT_GRACE_DAYS) : null);
		if (hobbyAt) return { kind: "ended", hobbyAt: hobbyAt.toISOString(), accountLead: ended.salesOwnerEmail };
	}
	return { kind: "none" };
}

/** The standing with the contract's private facts removed, for a viewer without the billing permission. */
export function publicStanding(standing: EnterpriseStanding): EnterpriseStanding {
	if (standing.kind !== "active") return standing;
	return { ...standing, contract: null, proCredit: null };
}

/** Reads the org's activations and decides where it stands at `now`. */
export async function readEnterpriseStanding(orgId: string, now: Date = new Date()): Promise<EnterpriseStanding> {
	const a = enterpriseActivation;
	const rows = await getServiceDb()
		.select({
			kind: a.kind,
			state: a.state,
			termStart: a.termStart,
			termEnd: a.termEnd,
			seats: a.seats,
			pilotDays: a.pilotDays,
			salesOwnerEmail: a.salesOwnerEmail,
			contactName: a.contactName,
			contactEmail: a.contactEmail,
			orderFormReference: a.orderFormReference,
			proHandover: a.proHandover,
			previousPlan: a.previousPlan,
			endedAt: a.endedAt,
			createdAt: a.createdAt,
		})
		.from(a)
		.where(and(eq(a.organizationId, orgId), inArray(a.state, ["scheduled", "active", "ended"])))
		.orderBy(desc(a.createdAt))
		.limit(20);
	return standingOf(rows, now);
}
