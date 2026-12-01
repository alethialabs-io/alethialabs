// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tax behaviour of Alethia's catalog prices, per currency. Its own module, with no runtime imports, so
// scripts/stripe-setup.ts (which creates the prices) and lib/billing/stripe-tax.ts (which bills them)
// read one constant without the setup script pulling in the console's billing config.

import type Stripe from "stripe";

/**
 * A price's tax behaviour per currency, and the reason for each. Stripe lets every currency option of
 * a price carry its own `tax_behavior`, and Stripe Tax's own default (`inferred_by_currency`) is this
 * same split, so a line with no explicit behaviour lands on the same answer.
 *
 *  · EUR is INCLUSIVE. EUR is what an EU buyer is billed in, and an EU consumer must be shown the
 *    price they pay, taxes included (Directive 2011/83/EU art. 6(1)(e)). With inclusive pricing the
 *    catalog's EUR amount IS the consumer's total: Stripe takes the 20% out of it, not on top of it.
 *    The cost of one price for both kinds of buyer: an EU business under reverse charge pays the same
 *    sticker amount with 0% VAT, so Alethia nets the full amount there and amount/1.2 from a consumer.
 *  · USD is EXCLUSIVE. USD buyers are non-EU businesses (non-EU consumers are refused), where no EU VAT
 *    is due, so the behaviour changes no amount today. Exclusive is the US convention, and keeps any
 *    future US sales tax added on top rather than carved out of the list price.
 */
export const TAX_BEHAVIOR_BY_CURRENCY = {
	usd: "exclusive",
	eur: "inclusive",
} as const satisfies Record<string, Stripe.PriceCreateParams.TaxBehavior>;
