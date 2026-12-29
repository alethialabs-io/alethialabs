// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which currency an organization is sold to and billed in. Founder ruling 2026-12-29: "EUR in the EU,
// USD everywhere else". The answer is decided here, never by the buyer: there is no currency toggle.
//
// The facts, most authoritative first:
//   1. a live subscription's currency — Stripe locks a subscription's currency at creation and refuses
//      a second live subscription in another currency on the same customer. One-off invoices are not
//      restricted by Stripe; we keep them (credit packs) in the subscription's currency ourselves, so an
//      organization that already pays keeps paying in what it pays in (nothing migrates);
//   2. the DECLARED billing country — EUR for an EU or EEA member state, Andorra, Monaco, San Marino
//      or Vatican City, USD for any other country (`resolveCurrency` over `EUR_BILLING_COUNTRIES`,
//      @repo/plan-catalog);
//   3. the request's country (Cloudflare's CF-IPCountry), only while no billing country is known yet.
//
// Pure and client-safe, so the purchase sheets predict the same currency the server then charges.

import { resolveCurrency, type SupportedCurrency } from "@repo/plan-catalog";

/** What the currency decision reads. */
export interface SaleCurrencyFacts {
	/** The currency of a live subscription the organization already has, or null. */
	readonly locked?: SupportedCurrency | null;
	/** The declared billing country (ISO 3166-1 alpha-2), or null/empty before one is declared. */
	readonly billingCountry?: string | null;
	/** The currency the request's own country resolves to — the fallback before a country is declared. */
	readonly requestCurrency: SupportedCurrency;
}

/** Whether `country` is a declared country at all: two letters once trimmed. */
export function isDeclaredCountry(country: string | null | undefined): country is string {
	return /^[A-Za-z]{2}$/.test(country?.trim() ?? "");
}

/** The currency the organization is sold to and billed in (see the order above). */
export function saleCurrency(facts: SaleCurrencyFacts): SupportedCurrency {
	if (facts.locked) return facts.locked;
	if (isDeclaredCountry(facts.billingCountry)) return resolveCurrency(facts.billingCountry);
	return facts.requestCurrency;
}
