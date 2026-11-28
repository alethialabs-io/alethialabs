// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What redeeming Pro time DOES to an organization (#7984) — the pure half. No I/O: given the org's
// billing row as it stands, the org's running gift or pass time, and the credit being redeemed, it
// answers one decision, which lib/gifts/apply.ts carries out under a row lock.
//
// THE RULINGS (2026-11-28, final). Gifts and guest passes are Pro only.
//   · No live plan → Pro applies at once, for the term, with no card and no payment-provider object:
//     the complimentary-grant path Early Access uses (a plan with a term end, which
//     `isManualGrantExpired` lapses on its own).
//   · An org on Enterprise (a contract or a subscription) → a kind refusal; the code is not spent.
//     Enterprise is activated by contract, a separate feature.
//   · An org paying a Pro provider subscription → REFUSED for now (`org_pays_for_pro`, #8018); the
//     code is not spent. The designed outcome is a credit, not a swap: the gift's term defers the next
//     renewal. But the renewal date is the provider's and the provider call does not exist
//     (lib/gifts/provider-deferral.ts refuses), so a credit could only be recorded as owed, never
//     delivered. The `renewal_deferred` decision is kept, behind `PROVIDER_DEFERRAL_AVAILABLE`, so
//     turning it back on is one constant once the provider call lands. Never billed twice either way:
//     nothing here creates a charge, and a deferral only ever moves a renewal later.
//   · An org on Pro with no provider subscription (a trial, an Early Access grant, a running gift)
//     → the term end is ours, and it moves out by the term. A second gift therefore queues: it starts
//     when the running one ends.
//   · A GIFT redeemed while a GUEST PASS runs replaces the pass from today (`granted` from now, with
//     `replacesPass`; apply.ts ends the pass credit at that instant).
//   · A GUEST PASS redeemed while a GIFT runs is refused for that org; the pass is not spent.

import { entitlementStatus, hasPlanSubscription, isManualGrantExpired } from "@/lib/billing/plan";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import type { GiftPlan } from "@/lib/db/schema/plan-gifts";
import { DAY_MS } from "./constants";
import { PROVIDER_DEFERRAL_AVAILABLE } from "./provider-deferral";

/** The billing-row columns a decision reads. */
export interface CreditBillingRow {
	plan: BillingPlan;
	status: BillingStatus;
	billingProvider: BillingProviderId | null;
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
	currentPeriodStart: Date | null;
	currentPeriodEnd: Date | null;
}

/** The credit being redeemed. */
export interface CreditRequest {
	plan: GiftPlan;
	termDays: number;
	/** Seats a granted plan carries; ignored when the org keeps its own plan. */
	seats: number | null;
	source: "gift" | "guest_pass";
}

/** The org's running gift or pass time: the source holding its plan now, and when the last of it ends. */
export interface RunningCredit {
	source: "gift" | "guest_pass";
	endsAt: Date;
}

/** Why a decision refuses. Every refusal leaves the code unspent. */
export type CreditRefusalReason = "org_on_enterprise" | "org_pays_for_pro" | "org_has_gift" | "open_ended_plan";

/** The one thing a redemption does. */
export type CreditDecision =
	| { mode: "granted"; plan: GiftPlan; seats: number | null; startsAt: Date; endsAt: Date; replacesPass: boolean }
	| { mode: "extended"; plan: GiftPlan; startsAt: Date; endsAt: Date }
	| { mode: "renewal_deferred"; plan: GiftPlan; provider: "stripe" | "paddle"; startsAt: Date; endsAt: Date }
	| { mode: "refused"; reason: CreditRefusalReason };

/** Whether the org holds a live plan of its own (the plan columns), at `now`. */
export function hasLivePlan(row: CreditBillingRow | null, now: Date): row is CreditBillingRow {
	if (!row || row.plan === "community") return false;
	if (isManualGrantExpired(row, now)) return false;
	const status = entitlementStatus(row, now);
	return status === "active" || status === "trialing";
}

/** `at` plus `days` days. */
function plusDays(at: Date, days: number): Date {
	return new Date(at.getTime() + days * DAY_MS);
}

/**
 * Decides what redeeming `credit` does to an org whose billing row is `row`, at `now`. `running` is
 * the org's running gift or pass time (apply.ts reads it under the row lock), or null.
 * `providerDeferral` says whether a paid provider subscription's renewal can be deferred; while it
 * cannot (the default, `PROVIDER_DEFERRAL_AVAILABLE`), a paid-Pro org is refused.
 */
export function decideCredit(
	row: CreditBillingRow | null,
	credit: CreditRequest,
	now: Date,
	running: RunningCredit | null = null,
	providerDeferral: boolean = PROVIDER_DEFERRAL_AVAILABLE,
): CreditDecision {
	const grantFromNow = (replacesPass: boolean): CreditDecision => ({
		mode: "granted",
		plan: credit.plan,
		seats: credit.seats,
		startsAt: now,
		endsAt: plusDays(now, credit.termDays),
		replacesPass,
	});
	if (!hasLivePlan(row, now)) return grantFromNow(false);
	if (row.plan === "enterprise") return { mode: "refused", reason: "org_on_enterprise" };

	if (hasPlanSubscription(row)) {
		if (!providerDeferral) return { mode: "refused", reason: "org_pays_for_pro" };
		const from = row.currentPeriodEnd && row.currentPeriodEnd.getTime() > now.getTime() ? row.currentPeriodEnd : now;
		return {
			mode: "renewal_deferred",
			plan: credit.plan,
			provider: row.paddleSubscriptionId != null ? "paddle" : "stripe",
			startsAt: from,
			endsAt: plusDays(from, credit.termDays),
		};
	}

	// Pro off-provider. A running gift or pass decides first.
	if (running && running.endsAt.getTime() > now.getTime()) {
		if (credit.source === "guest_pass" && running.source === "gift") return { mode: "refused", reason: "org_has_gift" };
		if (credit.source === "gift" && running.source === "guest_pass") return grantFromNow(true);
	}
	if (!row.currentPeriodEnd) return { mode: "refused", reason: "open_ended_plan" };
	return {
		mode: "extended",
		plan: credit.plan,
		startsAt: row.currentPeriodEnd,
		endsAt: plusDays(row.currentPeriodEnd, credit.termDays),
	};
}
