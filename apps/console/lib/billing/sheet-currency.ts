// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which currency a purchase sheet prices its plan in, and what it says beside that price. Before
// this, the Upgrade to Pro sheet's plan summary started in USD and stayed there: a Bulgarian consumer
// read "Pro $20 / seat / mo" on every step, including the payment step whose order summary said
// €18.00 + VAT = €21.60 — the currency they were actually charged in (`pinnedSaleCurrency`, #8378).
//
// The answer is the most authoritative fact the sheet holds at each step:
//   1. the intent, once it exists — the currency Stripe minted the subscription in;
//   2. the payer's declaration, while it is being given — an EU consumer is pinned to EUR;
//   3. the request's own default currency (`billing.salesOpen`, the server's geo read);
//   4. USD, while even that is in flight.
// Pure, so every step of the decision is a unit test rather than a sheet render.

import type { SupportedCurrency } from "@repo/plan-catalog";
import { type DeclaredBuyer, isEuConsumer, isEuCountry } from "@/lib/billing/eu-consumer";

/** What an opened subscription intent says about its currency. */
export interface IntentCurrency {
	readonly currency: SupportedCurrency;
	/** The server decided the currency whatever was requested (stripe-tax.ts `saleCurrencyPinned`). */
	readonly currencyPinned: boolean;
}

/** The facts a sheet holds when it prices its plan. */
export interface SheetCurrencyFacts {
	/** The opened intent, or null before one exists. */
	readonly intent: IntentCurrency | null;
	/** The payer's declaration so far (possibly partial), or null before any answer. */
	readonly buyer: DeclaredBuyer | null;
	/** The request's default currency from the server, or null while it is unknown. */
	readonly requestCurrency: SupportedCurrency | null;
}

/** The currency the sheet prices the plan in — the one the buyer will be charged in, as far as known. */
export function sheetCurrency(facts: SheetCurrencyFacts): SupportedCurrency {
	if (facts.intent) return facts.intent.currency;
	if (facts.buyer && isEuConsumer(facts.buyer)) return "eur";
	return facts.requestCurrency ?? "usd";
}

/**
 * Whether the buyer may still be an EU consumer: true until they declare an organization, or a
 * country outside the EU. An undeclared buyer may be one, which is why the plan cards show the
 * consumer price to everyone.
 */
function mayBeEuConsumer(buyer: DeclaredBuyer | null): boolean {
	if (!buyer) return true;
	if (buyer.capacity === "organization") return false;
	const country = buyer.billingCountry?.trim() ?? "";
	return country === "" || isEuCountry(country);
}

/**
 * Whether the sheet shows the VAT-inclusive consumer price (`consumerPriceLabel`) beside the list
 * price. Only in EUR — the currency every EU consumer is charged in, so a "$24 incl. VAT for EU
 * consumers" line would describe a sale that never happens — and only while the buyer may be an EU
 * consumer: a declared business is quoted net.
 */
export function showsConsumerPrice(
	buyer: DeclaredBuyer | null,
	currency: SupportedCurrency,
): boolean {
	return currency === "eur" && mayBeEuConsumer(buyer);
}

/**
 * Whether the payment step offers a USD/EUR choice. Not to a buyer whose currency the server pins:
 * the intent says so once it exists, and before that the declaration predicts it (an EU consumer).
 * A toggle there would re-create the intent in the currency it was already in.
 */
export function offersCurrencyChoice(
	intent: IntentCurrency | null,
	buyer: DeclaredBuyer | null,
): boolean {
	if (intent) return !intent.currencyPinned;
	return !(buyer && isEuConsumer(buyer));
}
