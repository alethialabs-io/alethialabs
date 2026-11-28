// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What redeeming plan time DOES to an organization (#7984) — the pure half. No I/O: given the
// organization's billing row as it stands and the credit being redeemed, it answers one decision,
// which lib/gifts/apply.ts carries out under a row lock.
//
// THE RULINGS (2026-11-28):
//   · No live plan → the plan applies at once, for the term, with no card and no payment-provider
//     object: the complimentary-grant path Early Access uses (a plan with a term end, which
//     `isManualGrantExpired` lapses on its own).
//   · A live plan of the SAME OR HIGHER rank than the gift → a credit, not a swap: the gift's term
//     defers the next renewal.
//       – With no provider subscription (an invoiced contract, an Early Access grant, a local trial,
//         an earlier gift), the term end is ours, so the deferral is moving it out by the term.
//       – With a provider subscription, the renewal date is the provider's. The deferral is recorded
//         and asked of the provider (lib/gifts/provider-deferral.ts), which today refuses.
//   · A gift of a HIGHER plan → the organization holds the higher plan for the term, then returns
//     to its own plan. The higher plan is an overlay (`organization_billing.gift_plan`) — the plan
//     columns stay the org's own, so a provider's webhook can never be overwritten by a gift, nor a
//     gift by a webhook. The org's own plan is deferred by the term as well, so the time it had left
//     is still there when it returns, and it is not billed for a period it spent on the gift.
//   · Never billed twice: nothing here creates a charge, and a deferral only ever moves a renewal
//     later.
//
// STACKING (round 2, 2026-11-28). While a gift or pass holds the org's own plan (a running credit of
// the own layer, and no plan subscription):
//   · a GIFT redeemed while a GUEST PASS runs replaces the pass from today — `granted` from now, with
//     `replacesPass`, and apply.ts ends the running pass credit at that instant;
//   · anything else queues: it starts when the running time ends. When it and everything queued
//     before it are the org's current plan, that is just the term moved out (`extended`); otherwise
//     it is `queued`, and the credit-notice sweep switches the plan when the queued credit starts.

import { entitlementStatus, hasPlanSubscription, isManualGrantExpired } from "@/lib/billing/plan";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import type { GiftPlan } from "@/lib/db/schema/plan-gifts";
import { DAY_MS, planRank } from "./constants";

/** The billing-row columns a decision reads. */
export interface CreditBillingRow {
	plan: BillingPlan;
	status: BillingStatus;
	billingProvider: BillingProviderId | null;
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
	currentPeriodStart: Date | null;
	currentPeriodEnd: Date | null;
	giftPlan: BillingPlan | null;
	giftPlanEndsAt: Date | null;
}

/** The credit being redeemed. */
export interface CreditRequest {
	plan: GiftPlan;
	termDays: number;
	/** Seats a granted plan carries; ignored when the org keeps its own plan. */
	seats: number | null;
	/** Where it comes from: a staff gift replaces a running guest pass, a pass never replaces anything. */
	source: "gift" | "guest_pass";
}

/** The org's running own-layer credit time: what holds its plan now, and when the last of it ends. */
export interface RunningCredit {
	/** The source of the credit running NOW. */
	source: "gift" | "guest_pass";
	/** The end of the last own-layer credit (a queue's tail), and the plan that tail holds. */
	endsAt: Date;
	tailPlan: GiftPlan;
}

/** How the org's own plan is deferred under an upgrade. */
export type UnderlyingDeferral =
	| { kind: "local"; newPeriodEnd: Date }
	| { kind: "provider"; provider: "stripe" | "paddle" }
	| { kind: "open_ended" };

/** The one thing a redemption does. */
export type CreditDecision =
	| { mode: "granted"; plan: GiftPlan; seats: number | null; startsAt: Date; endsAt: Date; replacesPass: boolean }
	| { mode: "queued"; plan: GiftPlan; seats: number | null; startsAt: Date; endsAt: Date }
	| { mode: "extended"; plan: GiftPlan; startsAt: Date; endsAt: Date }
	| { mode: "upgraded"; plan: GiftPlan; startsAt: Date; endsAt: Date; underlying: UnderlyingDeferral }
	| { mode: "renewal_deferred"; plan: GiftPlan; provider: "stripe" | "paddle"; startsAt: Date; endsAt: Date }
	| { mode: "refused"; reason: "open_ended_plan" };

/** Whether the org holds a live plan of its own (the plan columns), at `now`. */
export function hasLivePlan(row: CreditBillingRow | null, now: Date): row is CreditBillingRow {
	if (!row || row.plan === "community") return false;
	if (isManualGrantExpired(row, now)) return false;
	const status = entitlementStatus(row, now);
	return status === "active" || status === "trialing";
}

/** Which provider holds the org's plan subscription. */
function planProvider(row: CreditBillingRow): "stripe" | "paddle" {
	return row.paddleSubscriptionId != null ? "paddle" : "stripe";
}

/** `at` plus `days` days. */
function plusDays(at: Date, days: number): Date {
	return new Date(at.getTime() + days * DAY_MS);
}

/** The live gifted upgrade on the row at `now`, or null. */
function liveOverlay(row: CreditBillingRow, now: Date): { plan: BillingPlan; endsAt: Date } | null {
	if (!row.giftPlan || !row.giftPlanEndsAt) return null;
	return row.giftPlanEndsAt.getTime() > now.getTime() ? { plan: row.giftPlan, endsAt: row.giftPlanEndsAt } : null;
}

/**
 * Decides what redeeming `credit` does to an org whose billing row is `row`, at `now`. `running` is
 * the org's running own-layer credit time (lib/gifts/apply.ts reads it under the row lock), or null.
 */
export function decideCredit(
	row: CreditBillingRow | null,
	credit: CreditRequest,
	now: Date,
	running: RunningCredit | null = null,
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

	const subscribed = hasPlanSubscription(row);

	// A gift or pass holds the plan: replace a running pass with a gift, queue everything else.
	if (!subscribed && running && running.endsAt.getTime() > now.getTime()) {
		if (credit.source === "gift" && running.source === "guest_pass") return grantFromNow(true);
		const startsAt = running.endsAt;
		const endsAt = plusDays(startsAt, credit.termDays);
		// A pure same-plan chain only moves the end; anything else is switched to when it starts.
		if (credit.plan === row.plan && running.tailPlan === row.plan) {
			return { mode: "extended", plan: credit.plan, startsAt, endsAt };
		}
		return { mode: "queued", plan: credit.plan, seats: credit.seats, startsAt, endsAt };
	}

	if (planRank(credit.plan) <= planRank(row.plan)) {
		if (subscribed) {
			const from = row.currentPeriodEnd && row.currentPeriodEnd.getTime() > now.getTime() ? row.currentPeriodEnd : now;
			return {
				mode: "renewal_deferred",
				plan: credit.plan,
				provider: planProvider(row),
				startsAt: from,
				endsAt: plusDays(from, credit.termDays),
			};
		}
		// Off-provider: the term end is ours. An open-ended plan has no end to move.
		if (!row.currentPeriodEnd) return { mode: "refused", reason: "open_ended_plan" };
		return {
			mode: "extended",
			plan: credit.plan,
			startsAt: row.currentPeriodEnd,
			endsAt: plusDays(row.currentPeriodEnd, credit.termDays),
		};
	}

	// A higher plan: an overlay for the term. A live overlay of the same plan is extended from its end.
	const overlay = liveOverlay(row, now);
	const startsAt = overlay && overlay.plan === credit.plan ? overlay.endsAt : now;
	const underlying: UnderlyingDeferral = subscribed
		? { kind: "provider", provider: planProvider(row) }
		: row.currentPeriodEnd
			? { kind: "local", newPeriodEnd: plusDays(row.currentPeriodEnd, credit.termDays) }
			: { kind: "open_ended" };
	return { mode: "upgraded", plan: credit.plan, startsAt, endsAt: plusDays(startsAt, credit.termDays), underlying };
}
