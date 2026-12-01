// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tax behaviour of Alethia's catalog prices, per currency. Its own module, with no runtime imports, so
// scripts/stripe-setup.ts (which creates the prices) and lib/billing/stripe-tax.ts (which bills them)
// read one constant without the setup script pulling in the console's billing config.

import type Stripe from "stripe";

/**
 * A price's tax behaviour per currency: EXCLUSIVE in every currency. Stripe lets every currency
 * option of a price carry its own `tax_behavior`; both carry the same one, and the tax settings'
 * default (scripts/stripe-setup.ts DEFAULT_TAX_BEHAVIOR) is the same, so a line with no explicit
 * behaviour lands on the same answer.
 *
 * Founder ruling 2026-12-01: follow Anthropic and OpenAI, whose pricing pages state that prices
 * exclude applicable tax. A list price is the price before VAT; Stripe Checkout computes the VAT and
 * shows it, with the total, before the buyer pays, which is where a consumer is shown the price
 * they pay, taxes included (Directive 2011/83/EU art. 6(1)(e)).
 *
 * The consequence, per buyer:
 *  · An EU consumer pays the list price plus 20% Bulgarian VAT (the small-seller scheme places the
 *    sale in Bulgaria), so the EUR total is list × 1.2 and Alethia nets the list price.
 *  · An EU business under reverse charge pays the list price, with 0% VAT.
 *  · A USD buyer is a non-EU business (non-EU consumers are refused): no EU VAT is due, so the
 *    behaviour changes no amount today, and any future US sales tax is added on top of the list
 *    price rather than carved out of it.
 */
export const TAX_BEHAVIOR_BY_CURRENCY = {
	usd: "exclusive",
	eur: "exclusive",
} as const satisfies Record<string, Stripe.PriceCreateParams.TaxBehavior>;
