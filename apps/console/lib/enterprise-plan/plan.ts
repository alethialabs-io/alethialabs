// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What an activation does to an organization's billing row (#8081): put Enterprise on it, take a
// pilot off it, and work out the Pro credit when a contract replaces a paid Pro subscription.
//
// ONE WRITER. The plan columns are written through `upsertOrgBilling` (lib/billing/queries.ts), the
// console's off-provider writer — the one `setOrgPlan` wraps and the staff app's Enterprise grant
// (apps/admin `grantEnterprise`, Flow A) reaches through the set-plan route. It is called on the
// caller's transaction, with the row locked first (`lockBillingRow`). `setOrgPlan` itself is not used:
// it claims and sends the plan-welcome email on the pool, which would wait on this transaction's own
// row lock. Activation's emails are outbox rows instead.
//
// A PLAN THAT LAPSES ON ITS OWN. Enterprise is written with `current_period_end` = the end of its
// grace (a contract's term end plus 30 days, a pilot's end plus 7), so `isManualGrantExpired` lapses
// it to Hobby if every sweep stopped. The sweeps (./sweep.ts) also write the row down when it ends.
//
// NEVER OVER A LIVE SUBSCRIPTION. A row whose plan slot names a live provider subscription is never
// written here: that subscription's webhook owns the row and would write Pro back over Enterprise on
// its next event (lib/billing/events/apply.ts, "One slot"). A contract waits for the Pro subscription
// to be ended at the provider (`pro_handover`); a pilot is refused for such an org.

import { and, desc, eq, gt, inArray, lte } from "drizzle-orm";
import { upsertOrgBilling } from "@/lib/billing/queries";
import type { Tx } from "@/lib/db";
import { organizationBilling, paddleTransaction } from "@/lib/db/schema";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import type { EnterprisePreviousPlan, EnterpriseProHandover } from "@/types/jsonb.types";
import { DAY_MS, ENTERPRISE_PLAN } from "./constants";

/** The billing-row columns activation reads. */
export interface ActivationBillingRow {
	plan: BillingPlan;
	status: BillingStatus;
	seats: number | null;
	currentPeriodEnd: Date | null;
	stripeCustomerId: string | null;
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
}

/** The statuses in which a provider subscription still holds the row. */
const LIVE_SUBSCRIPTION: ReadonlySet<BillingStatus> = new Set(["active", "trialing", "past_due"]);

/** Reads the org's billing row under `FOR UPDATE`; null when it has none. */
export async function lockBillingRow(tx: Tx, orgId: string): Promise<ActivationBillingRow | null> {
	const ob = organizationBilling;
	const [row] = await tx
		.select({
			plan: ob.plan,
			status: ob.status,
			seats: ob.seats,
			currentPeriodEnd: ob.currentPeriodEnd,
			stripeCustomerId: ob.stripeCustomerId,
			stripeSubscriptionId: ob.stripeSubscriptionId,
			paddleSubscriptionId: ob.paddleSubscriptionId,
		})
		.from(ob)
		.where(eq(ob.organizationId, orgId))
		.for("update");
	return row ?? null;
}

/** The live provider subscription in the row's plan slot, or null. */
export function livePlanSubscription(
	row: ActivationBillingRow | null,
): { provider: "stripe" | "paddle"; subscriptionId: string } | null {
	if (!row || !LIVE_SUBSCRIPTION.has(row.status)) return null;
	if (row.paddleSubscriptionId) return { provider: "paddle", subscriptionId: row.paddleSubscriptionId };
	if (row.stripeSubscriptionId) return { provider: "stripe", subscriptionId: row.stripeSubscriptionId };
	return null;
}

/**
 * Puts Enterprise on the org: active, `seats`, lapsing at `planEndsAt`. The caller has locked the row
 * and checked {@link livePlanSubscription} is null. The Stripe customer id is kept (the writer would
 * otherwise clear it). A DEAD subscription id left in the plan slot is cleared — the writer clears a
 * Stripe one; a Paddle one is cleared here — because the Paddle webhook matches the row by that id, and
 * a redelivered cancellation of it would otherwise apply to the row again (same instant, same
 * subscription: lib/billing/events/apply.ts `sameSubscriptionMayApply`) and write Hobby over Enterprise.
 */
export async function writeEnterprisePlan(
	tx: Tx,
	orgId: string,
	row: ActivationBillingRow | null,
	seats: number,
	planEndsAt: Date,
): Promise<void> {
	await upsertOrgBilling(
		{
			organizationId: orgId,
			plan: ENTERPRISE_PLAN,
			status: "active",
			seats,
			currentPeriodEnd: planEndsAt,
			stripeCustomerId: row?.stripeCustomerId ?? null,
		},
		tx,
	);
	if (row?.paddleSubscriptionId) {
		await tx
			.update(organizationBilling)
			.set({ paddleSubscriptionId: null, updatedAt: new Date() })
			.where(
				and(
					eq(organizationBilling.organizationId, orgId),
					eq(organizationBilling.paddleSubscriptionId, row.paddleSubscriptionId),
				),
			);
	}
}

/** The plan columns a pilot will return the org to. */
export function previousPlanOf(row: ActivationBillingRow | null): EnterprisePreviousPlan {
	if (!row) return { hadRow: false, plan: "community", status: "none", seats: null, currentPeriodEnd: null };
	return {
		hadRow: true,
		plan: row.plan,
		status: row.status,
		seats: row.seats,
		currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
	};
}

/** Whether the row still holds the Enterprise plan an activation wrote, ending at `planEndsAt`. */
export function rowHoldsActivationPlan(row: ActivationBillingRow | null, planEndsAt: Date): boolean {
	return (
		row !== null &&
		row.plan === ENTERPRISE_PLAN &&
		livePlanSubscription(row) === null &&
		row.currentPeriodEnd !== null &&
		row.currentPeriodEnd.getTime() === planEndsAt.getTime()
	);
}

/**
 * Returns the org to `previous`, the plan it had before a pilot. Only while the row still holds the
 * pilot's own Enterprise (`planEndsAt`): a contract, a purchase or another grant written since is
 * never undone. True when it wrote the row. A previous plan whose own end has passed in the meantime
 * is restored as it was and lapses on its own (`isManualGrantExpired`).
 */
export async function restorePreviousPlan(
	tx: Tx,
	orgId: string,
	previous: EnterprisePreviousPlan,
	planEndsAt: Date,
): Promise<boolean> {
	const row = await lockBillingRow(tx, orgId);
	if (!rowHoldsActivationPlan(row, planEndsAt)) return false;
	await upsertOrgBilling(
		{
			organizationId: orgId,
			plan: previous.plan,
			status: previous.status,
			seats: previous.seats,
			currentPeriodEnd: previous.currentPeriodEnd ? new Date(previous.currentPeriodEnd) : null,
			stripeCustomerId: row?.stripeCustomerId ?? null,
		},
		tx,
	);
	return true;
}

/** Moves the end of the activation's Enterprise on the row, while the row still holds it. */
export async function moveActivationPlanEnd(tx: Tx, orgId: string, from: Date, to: Date): Promise<boolean> {
	const row = await lockBillingRow(tx, orgId);
	if (!row || !rowHoldsActivationPlan(row, from)) return false;
	await upsertOrgBilling(
		{
			organizationId: orgId,
			plan: ENTERPRISE_PLAN,
			status: "active",
			seats: row.seats,
			currentPeriodEnd: to,
			stripeCustomerId: row.stripeCustomerId,
		},
		tx,
	);
	return true;
}

/** A paid Pro period, as the transaction mirror holds it. */
export interface PaidProPeriod {
	start: Date;
	end: Date;
	subtotalMinor: number;
	currency: string;
}

/**
 * The credit for Pro time a contract's start leaves unused: from `startsAt` to the end of the paid
 * period covering it. Days are whole days, rounded up (a part day is credited). The amount is the
 * period's subtotal (before tax) pro rata by time, rounded down to the minor unit; null without a
 * mirrored paid period. Null overall when the period ends at or before the start (nothing is unused).
 */
export function proCredit(
	startsAt: Date,
	period: PaidProPeriod | null,
	rowPeriodEnd: Date | null,
): EnterpriseProHandover["credit"] {
	const end = period?.end ?? rowPeriodEnd;
	if (!end || end.getTime() <= startsAt.getTime()) return null;
	const unusedMs = end.getTime() - startsAt.getTime();
	const days = Math.ceil(unusedMs / DAY_MS);
	if (!period || period.start.getTime() > startsAt.getTime()) {
		return { days, periodStart: null, periodEnd: end.toISOString(), amountMinor: null, currency: null };
	}
	const lengthMs = period.end.getTime() - period.start.getTime();
	const amountMinor = lengthMs > 0 ? Math.floor((period.subtotalMinor * unusedMs) / lengthMs) : null;
	return {
		days,
		periodStart: period.start.toISOString(),
		periodEnd: period.end.toISOString(),
		amountMinor,
		currency: period.currency,
	};
}

/**
 * The paid Paddle period of `subscriptionId` covering `at`, from the transaction mirror; null when none
 * is mirrored. A refunded transaction is not a paid period.
 */
export async function paidPaddlePeriod(tx: Tx, subscriptionId: string, at: Date): Promise<PaidProPeriod | null> {
	const t = paddleTransaction;
	const [row] = await tx
		.select({
			start: t.billingPeriodStart,
			end: t.billingPeriodEnd,
			subtotalMinor: t.subtotalMinor,
			currency: t.currency,
			refundedAt: t.refundedAt,
		})
		.from(t)
		.where(
			and(
				eq(t.paddleSubscriptionId, subscriptionId),
				inArray(t.status, ["paid", "completed"]),
				lte(t.billingPeriodStart, at),
				gt(t.billingPeriodEnd, at),
			),
		)
		.orderBy(desc(t.billingPeriodStart))
		.limit(1);
	if (!row || !row.start || !row.end || row.refundedAt) return null;
	return { start: row.start, end: row.end, subtotalMinor: row.subtotalMinor, currency: row.currency };
}
