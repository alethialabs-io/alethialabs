// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which currency a purchase sheet prices its plan in, and what it says beside that price. The sheet
// never chooses: the server decides the currency from the declared billing country — EUR in the EU, the
// EEA, Andorra, Monaco, San Marino and Vatican City, USD everywhere else (lib/billing/sale-currency.ts, founder ruling 2026-12-29) — and this
// predicts that decision with the same function, so the summary is in the currency the buyer will be
// charged in at every step.
//
// The answer is the most authoritative fact the sheet holds at each step:
//   1. the intent, once it exists — the currency Stripe minted the subscription in;
//   2. the billing country the payer has declared (or is typing), decided by `saleCurrency`;
//   3. the server's answer for the organization (`billing.salesOpen` — a live subscription's
//      currency, the org's declared country, or before either the request's country);
//   4. USD, while even that is in flight.
// Pure, so every step of the decision is a unit test rather than a sheet render.

import type { SupportedCurrency } from "@repo/plan-catalog";
import { type DeclaredBuyer, isEuCountry } from "@/lib/billing/eu-consumer";
import { isDeclaredCountry, saleCurrency } from "@/lib/billing/sale-currency";

/** What an opened subscription intent says about its currency. */
export interface IntentCurrency {
	readonly currency: SupportedCurrency;
}

/** The facts a sheet holds when it prices its plan. */
export interface SheetCurrencyFacts {
	/** The opened intent, or null before one exists. */
	readonly intent: IntentCurrency | null;
	/** The payer's declaration so far (possibly partial), or null before any answer. */
	readonly buyer: DeclaredBuyer | null;
	/** The server's currency for the organization (`billing.salesOpen`), or null while it is unknown. */
	readonly requestCurrency: SupportedCurrency | null;
	/**
	 * Whether that currency is a LIVE subscription's (`billing.salesOpen` `currencyLocked`): Stripe will
	 * not bill one customer in two currencies, so a typed country does not change it.
	 */
	readonly requestCurrencyLocked?: boolean;
}

/** The currency the sheet prices the plan in — the one the buyer will be charged in, as far as known. */
export function sheetCurrency(facts: SheetCurrencyFacts): SupportedCurrency {
	if (facts.intent) return facts.intent.currency;
	const fallback = facts.requestCurrency ?? "usd";
	if (facts.requestCurrencyLocked && facts.requestCurrency) return facts.requestCurrency;
	const country = facts.buyer?.billingCountry;
	return isDeclaredCountry(country) ? saleCurrency({ billingCountry: country, requestCurrency: fallback }) : fallback;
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
