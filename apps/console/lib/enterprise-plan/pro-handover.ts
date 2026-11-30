// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Pro handover at a contract's start (#8227, ruling of 2026-11-30). When an Enterprise contract
// starts on an org that pays a Pro subscription, Pro ends THAT DAY through the billing provider's API
// (Paddle; Stripe where that provider holds the subscription), with no refund: the unused part of the
// Pro period is credited on the first Enterprise invoice (./plan.ts `proCredit`).
//
// THE ORDER.
//   1. ./start.ts, inside the activation's transaction, finds the live subscription on the org's row
//      and marks the handover `due` (with the credit as it stands). It does not call the provider: a
//      network call is not made while rows are locked.
//   2. {@link settleProHandover}, after that transaction commits, asks the provider to end the
//      subscription now. Then, in a new transaction under the activation's lock:
//        · the provider accepted → `providerEndedAt` is recorded with a `pro_handover_ended` event, and
//          the contract is started at once (./start.ts admits a row whose live subscription is the one
//          the provider just ended, and clears it from the row, so the provider's own cancellation
//          webhook finds nothing of ours to write over);
//        · the provider refused or could not be reached → the activation STAYS activated: `attempts`,
//          `lastAttemptAt` and `lastError` are recorded with a `pro_handover_failed` event, and the
//          handover is the staff queue's "Pro still active" item (./activations.ts lists it). The org
//          keeps the Pro it pays for, never Hobby, until a retry works.
//   3. Retries: the sweep calls {@link settleProHandover} for every due handover on each pass, and an
//      admin can retry one at once from the staff API.
//
// Every provider call is idempotent here: a subscription the provider already reports canceled is an
// accepted end, so a retry after a lost answer settles instead of failing again.

import { eq } from "drizzle-orm";
import { cancelPaddleSubscriptionNow } from "@/lib/billing/paddle/subscriptions";
import { paddleClient } from "@/lib/billing/paddle/api";
import { getStripe } from "@/lib/billing/stripe";
import { getServiceDb, type Tx } from "@/lib/db";
import { enterpriseActivation, enterpriseEvent } from "@/lib/db/schema";
import type { EnterpriseActivation } from "@/lib/db/schema/enterprise";
import { log } from "@/lib/observability/log";
import type { EnterpriseProHandover } from "@/types/jsonb.types";
import { recordEnterpriseAudit } from "./audit";
import { proStillActive } from "./records";
import { type ContractStart, startContractOnTx } from "./start";

/** The subscription a handover ends. */
export interface ProSubscriptionRef {
	provider: "stripe" | "paddle";
	subscriptionId: string;
}

/** Ends a Pro subscription at its provider now; throws when the provider did not accept it. */
export type EndProSubscription = (sub: ProSubscriptionRef) => Promise<void>;

/** The longest provider error kept on the handover. */
const ERROR_MAX = 500;

/** Ends `sub` at its provider now, with no refund or proration (the credit is ours to give). */
export const endProSubscriptionNow: EndProSubscription = async (sub) => {
	if (sub.provider === "paddle") {
		await cancelPaddleSubscriptionNow(paddleClient(), sub.subscriptionId);
		return;
	}
	const stripe = getStripe();
	const current = await stripe.subscriptions.retrieve(sub.subscriptionId);
	if (current.status === "canceled") return;
	await stripe.subscriptions.cancel(sub.subscriptionId, { prorate: false, invoice_now: false });
};

/** `message` cut to {@link ERROR_MAX} characters, on one line. */
export function handoverError(err: unknown): string {
	const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
	return message.replace(/\s+/g, " ").slice(0, ERROR_MAX);
}

/** The handover after a provider attempt at `now`. */
export function afterProviderAttempt(
	handover: EnterpriseProHandover,
	outcome: { ok: true } | { ok: false; error: string },
	now: Date,
): EnterpriseProHandover {
	const attempts = (handover.attempts ?? 0) + 1;
	return outcome.ok
		? { ...handover, attempts, lastAttemptAt: now.toISOString(), lastError: null, providerEndedAt: now.toISOString() }
		: { ...handover, attempts, lastAttemptAt: now.toISOString(), lastError: outcome.error };
}

/** What settling a handover did. */
export type HandoverSettlement =
	| { outcome: "not_due" }
	| { outcome: "ended"; start: ContractStart }
	| { outcome: "failed"; error: string };

/** Reads one activation `FOR UPDATE`. */
async function lockActivation(tx: Tx, id: string): Promise<EnterpriseActivation | null> {
	const [row] = await tx.select().from(enterpriseActivation).where(eq(enterpriseActivation.id, id)).for("update");
	return row ?? null;
}

/**
 * Ends the Pro subscription of a due handover at its provider, then records the outcome and, on
 * success, starts the contract (see the header). Never throws for a provider failure: that is recorded.
 * `actor` is who set it off, for the platform log: the contact who activated, the sweep, or an admin.
 */
export async function settleProHandover(
	activationId: string,
	actor: string,
	now: Date = new Date(),
	end: EndProSubscription = endProSubscriptionNow,
): Promise<HandoverSettlement> {
	const db = getServiceDb();
	const [before] = await db.select().from(enterpriseActivation).where(eq(enterpriseActivation.id, activationId)).limit(1);
	if (!before || !proStillActive(before) || !before.proHandover) return { outcome: "not_due" };
	const sub: ProSubscriptionRef = { provider: before.proHandover.provider, subscriptionId: before.proHandover.subscriptionId };

	let outcome: { ok: true } | { ok: false; error: string };
	try {
		await end(sub);
		outcome = { ok: true };
	} catch (err) {
		outcome = { ok: false, error: handoverError(err) };
		log.warn("[enterprise] the Pro subscription could not be ended at the provider", {
			activation_id: activationId,
			provider: sub.provider,
		});
	}

	return db.transaction(async (tx): Promise<HandoverSettlement> => {
		const row = await lockActivation(tx, activationId);
		// Another pass settled it while the provider was asked.
		if (!row || !proStillActive(row) || !row.proHandover || row.proHandover.subscriptionId !== sub.subscriptionId) {
			return { outcome: "not_due" };
		}
		const next = afterProviderAttempt(row.proHandover, outcome, now);
		const [updated] = await tx
			.update(enterpriseActivation)
			.set({ proHandover: next, updatedAt: now })
			.where(eq(enterpriseActivation.id, row.id))
			.returning();
		if (!updated) return { outcome: "not_due" };
		if (!outcome.ok) {
			await tx.insert(enterpriseEvent).values({
				kind: "pro_handover_failed",
				activationId: row.id,
				organizationId: row.organizationId,
				payload: {
					kind: "pro_handover_failed",
					provider: sub.provider,
					subscriptionId: sub.subscriptionId,
					attempt: next.attempts ?? 1,
					error: outcome.error,
				},
				createdAt: now,
			});
			return { outcome: "failed", error: outcome.error };
		}
		await tx.insert(enterpriseEvent).values({
			kind: "pro_handover_ended",
			activationId: row.id,
			organizationId: row.organizationId,
			payload: { kind: "pro_handover_ended", provider: sub.provider, subscriptionId: sub.subscriptionId, credit: next.credit },
			createdAt: now,
		});
		await recordEnterpriseAudit(tx, {
			actor,
			action: "enterprise_pro_handover_end",
			orgId: row.organizationId,
			input: { activationId: row.id, provider: sub.provider, subscriptionId: sub.subscriptionId },
		});
		return { outcome: "ended", start: await startContractOnTx(tx, updated, now) };
	});
}
