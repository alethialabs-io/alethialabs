// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The numbers of gifted plan time (#7984), in one place. Changing what a pass gives, how many a plan
// hands out or how long a code lives is an edit here and nowhere else.

import type { BillingPlan } from "@/lib/db/schema/enums";
import type { GiftPlan } from "@/lib/db/schema/plan-gifts";

/** How long an unredeemed code (a staff gift or a guest pass) stays redeemable, in days. */
export const CODE_TTL_DAYS = 30;

/** One month of a gift's term, in days. A 12-month gift is 360 days, never a calendar year. */
export const GIFT_MONTH_DAYS = 30;

/**
 * Guest passes a PAYING organization receives per calendar month (UTC), by its own plan. Unused
 * passes do not roll over: the allowance is counted against passes issued in the current month only.
 *
 * Pro is the `team` plan id. The ruling of 2026-11-28 names "Pro: 3, Team: 10"; the plan ladder has
 * Hobby, Pro and Enterprise and no separate Team plan, so the 10 is held by Enterprise until a Team
 * plan exists. A plan absent here receives none.
 */
export const GUEST_PASSES_PER_MONTH: Readonly<Partial<Record<BillingPlan, number>>> = {
	team: 3,
	enterprise: 10,
};

/** The plan a guest pass gives. */
export const GUEST_PASS_PLAN: GiftPlan = "team";

/** How long a guest pass's plan lasts, in days. */
export const GUEST_PASS_DAYS = 14;

/** The due notices before a credit ends, in days before its end. */
export const CREDIT_NOTICE_LEAD_DAYS = [7, 1] as const;

/** How long after a credit ended its `credit_ended` notice may still be written. */
export const CREDIT_ENDED_WINDOW_DAYS = 7;

/** Redemption attempts one person may make per hour, gifts and passes together. */
export const REDEEM_ATTEMPTS_PER_HOUR = 10;

/** Codes one sending organization may issue per hour (beside its monthly allowance). */
export const PASS_ISSUES_PER_HOUR = 20;

/** One day in milliseconds. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** A plan's place on the ladder: a higher number is a higher plan. */
export function planRank(plan: BillingPlan): number {
	switch (plan) {
		case "community":
			return 0;
		case "team":
			return 1;
		case "enterprise":
			return 2;
		default: {
			const unhandled: never = plan;
			return unhandled;
		}
	}
}

/** The higher of two plans. */
export function higherPlan(a: BillingPlan, b: BillingPlan): BillingPlan {
	return planRank(a) >= planRank(b) ? a : b;
}
