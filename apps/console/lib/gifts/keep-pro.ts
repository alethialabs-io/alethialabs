// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Keep Pro" before a gift ends (#8019): whether an organization's Pro is held by gifted time, and
// when that time runs out — the date a paid Pro subscription bought now is first charged.
//
// GIFT-HELD means the org's own plan columns carry Pro with no provider subscription behind them, and
// the end of that Pro IS the end of a gift or guest-pass credit. A gift lives on those columns
// (lib/gifts/apply.ts writes `current_period_end`), so the row's end and the last credit's end are the
// same instant; a queued gift moved the end out, so the row's end is the tail of the queue. A Pro
// period that is not a credit's end — an Early Access grant, a contract, a local card-less trial with
// no gift behind it — is not gift-held, and the checkout keeps treating it as before.
//
// What this answers is a DATE, not a permission: the caller (app/server/actions/checkout.ts) has
// already authorized a billing manager and runs the purchase gate exactly as for any purchase.

import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { planCredit } from "@/lib/db/schema";
import { OWN_LAYER_MODES } from "@/lib/db/schema/plan-gifts";

/** The billing-row columns the answer reads. */
export interface KeepProRow {
	plan: string;
	status: string;
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
	currentPeriodEnd: Date | null;
}

/**
 * Whether `row` holds a running Pro period of its own at `now`, with no provider subscription — the
 * only shape gifted time takes. Its end is the candidate first-charge date; null when it is not one.
 */
export function ownProPeriodEnd(row: KeepProRow | null, now: Date): Date | null {
	if (!row || row.plan !== "team") return null;
	if (row.stripeSubscriptionId !== null || row.paddleSubscriptionId !== null) return null;
	if (row.status !== "active" && row.status !== "trialing") return null;
	if (!row.currentPeriodEnd || row.currentPeriodEnd.getTime() <= now.getTime()) return null;
	return row.currentPeriodEnd;
}

/**
 * When the org's gift-held Pro ends — the first-charge date of a Pro subscription bought now — or
 * null when its Pro is not held by a gift or guest pass at `now` (see the header). The row's end is
 * compared to the credits' ends at millisecond precision, as the notice sweep does.
 */
export async function giftHeldProEnd(orgId: string, row: KeepProRow | null, now: Date = new Date()): Promise<Date | null> {
	const end = ownProPeriodEnd(row, now);
	if (end === null) return null;
	const [credit] = await getServiceDb()
		.select({ id: planCredit.id })
		.from(planCredit)
		.where(
			and(
				eq(planCredit.organizationId, orgId),
				inArray(planCredit.mode, OWN_LAYER_MODES),
				gt(planCredit.endsAt, now),
				sql`date_trunc('milliseconds', ${planCredit.endsAt}) = date_trunc('milliseconds', ${end.toISOString()}::timestamptz)`,
			),
		)
		.limit(1);
	return credit ? end : null;
}
