// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The numbers of gifted plan time (#7984), in one place. Changing what a pass gives or how long a
// code lives is an edit here and nowhere else. How many passes a plan hands out is part of the plan's
// terms, so it is the plan's catalog version in `@repo/plan-catalog`, read below.

import { currentPlanCatalogVersion } from "@repo/plan-catalog";
import type { BillingPlan } from "@/lib/db/schema/enums";
import type { GiftPlan } from "@/lib/db/schema/plan-gifts";

/**
 * How long an unredeemed link stays redeemable, in days: a guest-pass link always, 30 days after it
 * is sent (lib/gifts/guest-passes.ts `passExpiry`); a staff gift link by default, where staff may set
 * another expiry up to `MAX_CODE_TTL_DAYS`.
 */
export const CODE_TTL_DAYS = 30;

/** The furthest out staff may set a gift link's expiry, in days. */
export const MAX_CODE_TTL_DAYS = 365;

/** One month of a gift's term, in days. A 12-month gift is 360 days, never a calendar year. */
export const GIFT_MONTH_DAYS = 30;

/**
 * Guest passes a PAYING organization receives per calendar month (UTC), by its own plan: 3 on Pro
 * (`pro`), 10 on Enterprise (ruling of 2026-11-28). Unused passes
 * do not roll over: the allowance counts passes issued in the current month only. Hobby gets none.
 * The figures are each plan's catalog version on sale now (`guestPasses.perMonth` in
 * `@repo/plan-catalog`).
 */
export const GUEST_PASSES_PER_MONTH: Readonly<Partial<Record<BillingPlan, number>>> = {
	pro: currentPlanCatalogVersion("pro").limits["guestPasses.perMonth"],
	enterprise: currentPlanCatalogVersion("enterprise").limits["guestPasses.perMonth"],
};

/** The plan a guest pass gives. */
export const GUEST_PASS_PLAN: GiftPlan = "pro";

/** How long a guest pass's plan lasts, in days. */
export const GUEST_PASS_DAYS = 14;

/** Days before the end that the ending notices go out: gifts at 7 and 1, guest passes at 3 and 1. */
export const ENDING_NOTICE_DAYS = { gift: [7, 1], guest_pass: [3, 1] } as const;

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
		case "pro":
			return 1;
		case "enterprise":
			return 2;
		default: {
			const unhandled: never = plan;
			return unhandled;
		}
	}
}
