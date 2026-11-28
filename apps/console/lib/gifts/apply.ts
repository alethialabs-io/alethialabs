// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Carries out a credit decision (lib/gifts/decide.ts) on the caller's transaction (#7984).
//
// THE ROW LOCK. The org's billing row is created if absent and then read `FOR UPDATE`, and the
// decision is made from THAT read — so two redemptions for one org, or a redemption racing a
// provider webhook, are serialised on the row, and no decision is taken from a row that moved.
//
// WHAT IS WRITTEN. Only the columns the decision names. The provider linkage (Stripe/Paddle ids,
// `billing_provider`) is never touched: a grant or extension goes onto a row with no plan
// subscription, and the UPDATE re-checks that in its WHERE, so a webhook that attached a subscription
// a moment earlier wins and the redemption fails rather than writing a free plan over a paid one.
//
// A REFUSAL ROLLS BACK. Every refusal throws CreditRefusal, so the caller's transaction — which also
// marks the code redeemed — rolls back and the code is NOT spent.

import { and, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { organizationBilling, planCredit, planCreditEvent } from "@/lib/db/schema";
import { OWN_LAYER_MODES, type ProviderDeferralState } from "@/lib/db/schema/plan-gifts";
import { type CreditDecision, type CreditRefusalReason, type CreditRequest, decideCredit, type RunningCredit } from "./decide";

/** A redemption the decision (or the guarded write) refused; carried out of the transaction so it rolls back. */
export class CreditRefusal extends Error {
	readonly reason: CreditRefusalReason | "billing_conflict";

	constructor(reason: CreditRefusalReason | "billing_conflict") {
		super(reason);
		this.name = "CreditRefusal";
		this.reason = reason;
	}
}

/** What applying a credit did. */
export interface AppliedCredit {
	creditId: string;
	decision: Exclude<CreditDecision, { mode: "refused" }>;
	providerDeferral: ProviderDeferralState;
}

/** Locks the org's billing row, creating an empty one first when it has none. */
async function lockBillingRow(tx: Tx, orgId: string) {
	await tx.insert(organizationBilling).values({ organizationId: orgId }).onConflictDoNothing();
	const [row] = await tx
		.select({
			plan: organizationBilling.plan,
			status: organizationBilling.status,
			billingProvider: organizationBilling.billingProvider,
			stripeSubscriptionId: organizationBilling.stripeSubscriptionId,
			paddleSubscriptionId: organizationBilling.paddleSubscriptionId,
			currentPeriodStart: organizationBilling.currentPeriodStart,
			currentPeriodEnd: organizationBilling.currentPeriodEnd,
		})
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.for("update");
	if (!row) throw new Error("the billing row could not be created");
	return row;
}

/**
 * The org's running gift or pass time at `now` (read on the caller's transaction, after the
 * billing-row lock, so it cannot move under the decision), or null when none holds its plan.
 */
async function runningCredit(tx: Tx, orgId: string, now: Date): Promise<RunningCredit | null> {
	const own = and(eq(planCredit.organizationId, orgId), inArray(planCredit.mode, OWN_LAYER_MODES));
	const [tail] = await tx
		.select({ endsAt: planCredit.endsAt })
		.from(planCredit)
		.where(and(own, gt(planCredit.endsAt, now)))
		.orderBy(desc(planCredit.endsAt))
		.limit(1);
	if (!tail) return null;
	const [current] = await tx
		.select({ source: planCredit.source })
		.from(planCredit)
		.where(and(own, lte(planCredit.startsAt, now), gt(planCredit.endsAt, now)))
		.orderBy(desc(planCredit.startsAt))
		.limit(1);
	if (!current) return null;
	return { source: current.source, endsAt: tail.endsAt };
}

/**
 * Ends every running or queued guest-pass credit of the org at `now`, because a gift replaced it. A
 * queued pass that has not started is cut to just after its own start (`ends_at > starts_at` holds).
 */
async function endPassCredits(tx: Tx, orgId: string, now: Date): Promise<void> {
	await tx
		.update(planCredit)
		.set({ endsAt: sql`greatest(${now.toISOString()}::timestamptz, ${planCredit.startsAt} + interval '1 millisecond')` })
		.where(
			and(
				eq(planCredit.organizationId, orgId),
				eq(planCredit.source, "guest_pass"),
				inArray(planCredit.mode, OWN_LAYER_MODES),
				gt(planCredit.endsAt, now),
			),
		);
}

/** The WHERE every local write shares: this org, and still no plan subscription at any provider. */
function noPlanSubscription(orgId: string) {
	return and(
		eq(organizationBilling.organizationId, orgId),
		isNull(organizationBilling.stripeSubscriptionId),
		isNull(organizationBilling.paddleSubscriptionId),
	);
}

/** Applies the decision's billing-row write. Throws CreditRefusal when the guarded write found nothing. */
async function writeBilling(tx: Tx, orgId: string, decision: AppliedCredit["decision"], now: Date): Promise<void> {
	const ob = organizationBilling;
	if (decision.mode === "renewal_deferred") return;
	const written =
		decision.mode === "granted"
			? await tx
					.update(ob)
					.set({
						plan: decision.plan,
						status: "active",
						seats: decision.seats,
						currentPeriodStart: decision.startsAt,
						currentPeriodEnd: decision.endsAt,
						cancelEffectiveAt: null,
						updatedAt: now,
					})
					.where(noPlanSubscription(orgId))
					.returning({ id: ob.id })
			: await tx
					.update(ob)
					.set({ currentPeriodEnd: decision.endsAt, updatedAt: now })
					.where(noPlanSubscription(orgId))
					.returning({ id: ob.id });
	if (written.length === 0) throw new CreditRefusal("billing_conflict");
}

/**
 * Decides and applies `credit` for `orgId` on `tx`, and records the credit. Throws CreditRefusal for
 * a decision that refuses, so the caller's transaction (which also consumes the code) rolls back.
 */
export async function applyCreditOnTx(
	tx: Tx,
	input: { orgId: string; userId: string; credit: CreditRequest; now: Date },
): Promise<AppliedCredit> {
	const row = await lockBillingRow(tx, input.orgId);
	const running = await runningCredit(tx, input.orgId, input.now);
	const decision = decideCredit(row, input.credit, input.now, running);
	if (decision.mode === "refused") throw new CreditRefusal(decision.reason);
	await writeBilling(tx, input.orgId, decision, input.now);
	if (decision.mode === "granted" && decision.replacesPass) await endPassCredits(tx, input.orgId, input.now);

	const providerDeferral: ProviderDeferralState = decision.mode === "renewal_deferred" ? "pending" : "not_needed";
	const [credit] = await tx
		.insert(planCredit)
		.values({
			organizationId: input.orgId,
			source: input.credit.source,
			plan: decision.plan,
			mode: decision.mode,
			termDays: input.credit.termDays,
			seats: decision.mode === "granted" ? decision.seats : null,
			startsAt: decision.startsAt,
			endsAt: decision.endsAt,
			providerDeferral,
			redeemedByUserId: input.userId,
		})
		.returning({ id: planCredit.id });
	if (!credit) throw new Error("the credit could not be recorded");
	return { creditId: credit.id, decision, providerDeferral };
}

/** The provider a pending deferral is owed by, or null when none is. */
export function deferralProvider(decision: AppliedCredit["decision"]): "stripe" | "paddle" | null {
	return decision.mode === "renewal_deferred" ? decision.provider : null;
}

/** Records a `provider_deferral_pending` event for a credit whose provider call refused. */
export async function recordPendingDeferral(
	tx: Tx,
	input: { orgId: string; creditId: string; termDays: number; provider: "stripe" | "paddle" },
): Promise<void> {
	await tx.insert(planCreditEvent).values({
		kind: "provider_deferral_pending",
		organizationId: input.orgId,
		creditId: input.creditId,
		payload: {
			kind: "provider_deferral_pending",
			creditId: input.creditId,
			termDays: input.termDays,
			provider: input.provider,
		},
	});
}
