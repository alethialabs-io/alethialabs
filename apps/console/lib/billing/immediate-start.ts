// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A consumer's request that the service start inside the 14-day withdrawal period, and their
// acknowledgement of what withdrawing then costs (CRD art. 14(3), as the ЗЗП transposes it).
//
// WHY IT IS REQUIRED, NOT OPTIONAL. Everything Alethia sells starts at payment: a plan unlocks and a
// credit pack is spendable the moment the card is charged. A consumer whose service started without
// the request may withdraw and owe nothing; one who requested it without the acknowledgement owes
// nothing either (`withdrawalOutcome` in @repo/legal/commerce). So every purchase surface asks a
// consumer for both, with one UNTICKED checkbox (text: `immediateStartRequest`), and the intent
// action refuses a consumer order without them. An organization order carries neither: the
// withdrawal right is a consumer's.
//
// THE RECORD. `orderPerformanceFor` turns the consent into the three `commerce_order` columns the
// withdrawal accounting reads (`performance_start`, `proportional_charge_acknowledged_at`,
// `withdrawal_period_ends_at`), and `recordPaidOrder` writes them in the same action that mints the
// intent — the only place the server can be sure the consent came before anything was payable.
//
// Client-safe: no database or Stripe import. The sheets import its TYPES; the server actions import
// the parser through `requireOrderPerformance` (lib/billing/paid-order.ts), which throws the refusal.

import { type PayerCapacity, WITHDRAWAL_PERIOD_DAYS } from "@repo/legal/commerce";
import { z } from "zod";

/**
 * The consent as a sheet sends it. Both halves are literal `true`: a request without the
 * acknowledgement is a different legal act with a different price (the trader may keep nothing), so
 * the record never holds one without the other.
 */
export const immediateStartConsentSchema = z.object({
	startNow: z.literal(true),
	proportionalChargeAcknowledged: z.literal(true),
});

/** A consumer's immediate-start request and acknowledgement, as the intent actions take it. */
export type ImmediateStartConsent = z.infer<typeof immediateStartConsentSchema>;

/** The consent a ticked checkbox stands for. */
export const IMMEDIATE_START_CONSENT: ImmediateStartConsent = {
	startNow: true,
	proportionalChargeAcknowledged: true,
};

/** The order record's consumer-rights columns, for `recordPaidOrder`. */
export interface OrderPerformance {
	/** `immediate` for a consumer who asked for it; null for an organization order. */
	readonly performanceStart: "immediate" | null;
	/** When the consumer acknowledged the proportional charge; null for an organization order. */
	readonly proportionalChargeAcknowledgedAt: Date | null;
	/** When the consumer's withdrawal period ends; null for an organization order. */
	readonly withdrawalPeriodEndsAt: Date | null;
}

/** An organization order's columns: none of the consumer-rights facts apply. */
export const NO_CONSUMER_PERFORMANCE: OrderPerformance = {
	performanceStart: null,
	proportionalChargeAcknowledgedAt: null,
	withdrawalPeriodEndsAt: null,
};

/** The sentence a consumer is refused with when the consent did not arrive. */
export const IMMEDIATE_START_REQUIRED_MESSAGE =
	"Ask for the service to start straight away, and confirm what withdrawing would cost, before ordering.";

/** One day, in milliseconds. */
const DAY_MS = 86_400_000;

/**
 * The order's consumer-rights columns for a payer of `capacity`, or the refusal when a consumer's
 * consent is missing or malformed. `consent` is input from the browser and is parsed here, never
 * trusted. An organization's consent, if one is sent, is ignored: it records nothing. An undeclared
 * capacity records nothing either — the paid-conversion gate, which runs first, refuses it.
 */
export function orderPerformanceFor(
	capacity: PayerCapacity | null | undefined,
	consent: unknown,
	now: Date = new Date(),
): { readonly ok: true; readonly performance: OrderPerformance } | { readonly ok: false; readonly message: string } {
	if (capacity !== "consumer") return { ok: true, performance: NO_CONSUMER_PERFORMANCE };
	if (!immediateStartConsentSchema.safeParse(consent).success) {
		return { ok: false, message: IMMEDIATE_START_REQUIRED_MESSAGE };
	}
	return {
		ok: true,
		performance: {
			performanceStart: "immediate",
			proportionalChargeAcknowledgedAt: now,
			withdrawalPeriodEndsAt: new Date(now.getTime() + WITHDRAWAL_PERIOD_DAYS * DAY_MS),
		},
	};
}
