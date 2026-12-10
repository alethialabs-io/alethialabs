// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The currency a buyer was SHOWN on the public pricing page, carried into hosted Checkout so the
// buyer is charged in it. Before this, the pricing page and Checkout each guessed the currency on
// their own: the page from Cloudflare's CF-IPCountry (EUR with no header), Checkout from Stripe's own
// IP lookup (no `currency` param unless the buyer was a pinned EU consumer). Two guesses can
// disagree, and the price shown must equal the price charged. The pricing page's "Start free trial"
// link now carries `currency=<code>` through sign-up to `/start`, which hands it to
// `createCheckoutSession`.
//
// A URL parameter is input, so it is narrowed to a supported currency AND checked against the live
// Stripe prices the session will bill; anything else is ignored and the request's geo default stands.
//
// The one buyer it does not decide for is a declared EU consumer while Stripe Tax is on: that buyer
// is pinned to EUR (stripe-tax.ts `pinnedSaleCurrency`), the tax-inclusive price. Where that pin
// changes the currency the buyer was shown, Checkout says so in plain words beside the pay button,
// on the page that shows the EUR amount, before any payment (`currencyChangeNote`).
// Pure, so every branch is a unit test.

import { asSupportedCurrency, type SupportedCurrency } from "@repo/plan-catalog";

/** The currency fields of a Stripe Price, as `prices.retrieve(..., { expand: ["currency_options"] })` returns them. */
export interface PriceCurrencies {
	readonly currency: string;
	readonly currency_options?: { readonly [currency: string]: unknown } | null;
}

/** The query parameter the pricing page's checkout links carry. */
export const SHOWN_CURRENCY_PARAM = "currency";

/** Whether a Stripe Price can bill in `currency`: its own currency, or one of its `currency_options`. */
export function priceQuotes(price: PriceCurrencies, currency: SupportedCurrency): boolean {
	return price.currency === currency || Boolean(price.currency_options?.[currency]);
}

/**
 * The shown currency, when it is a currency the product sells AND every price the session bills can
 * bill in it; null otherwise (absent, malformed, unsupported, or a price without that option), so
 * the caller falls back to the request's geo default.
 */
export function validatedShownCurrency(
	raw: string | null | undefined,
	prices: readonly PriceCurrencies[],
): SupportedCurrency | null {
	const currency = asSupportedCurrency(raw?.trim().toLowerCase() ?? "");
	if (!currency || prices.length === 0) return null;
	return prices.every((p) => priceQuotes(p, currency)) ? currency : null;
}

/** The Checkout note for a buyer shown `shown` and charged `charged`; null when they are the same or nothing was shown. */
export function currencyChangeNote(
	shown: SupportedCurrency | null,
	charged: SupportedCurrency,
): string | null {
	if (!shown || shown === charged) return null;
	return charged === "eur"
		? "Our pricing page showed you prices in US dollars. You declared yourself a consumer in the EU, so you are billed in euros, with VAT included. The amount on this page is the amount you will be charged."
		: "Our pricing page showed you prices in euros. You are billed in US dollars. The amount on this page is the amount you will be charged.";
}

/** `/start` for the Pro trial, keeping the shown currency so a detour through sign-in or the terms does not drop it. */
export function startTrialPath(shown: SupportedCurrency | null): string {
	return shown ? `/start?plan=pro&trial=1&${SHOWN_CURRENCY_PARAM}=${shown}` : "/start?plan=pro&trial=1";
}
