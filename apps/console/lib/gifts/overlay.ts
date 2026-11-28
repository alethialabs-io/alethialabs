// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The gifted-upgrade overlay on an org's billing row (#7984): `gift_plan` holds a higher plan than the
// org's own until `gift_plan_ends_at`. Pure — the entitlement readers (lib/billing/queries.ts,
// lib/billing/collaboration.ts) ask it, and only lib/gifts/apply.ts writes the columns.

import type { BillingPlan } from "@/lib/db/schema/enums";

/** The billing-row columns the overlay lives in. */
export interface GiftOverlayColumns {
	giftPlan: BillingPlan | null;
	giftPlanEndsAt: Date | null;
}

/** The plan a live gifted upgrade holds on the row at `now`, or null when there is none or it ended. */
export function liveGiftPlan(billing: GiftOverlayColumns, now: Date = new Date()): BillingPlan | null {
	if (!billing.giftPlan || !billing.giftPlanEndsAt) return null;
	return billing.giftPlanEndsAt.getTime() > now.getTime() ? billing.giftPlan : null;
}
