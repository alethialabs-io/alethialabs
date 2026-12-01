// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The market cells for a DIRECT sale — Alethia Labs as the seller, Stripe only its card processor —
// next to the merchant-of-record cells in mor-markets.ts (Stripe-direct under Наредба Н-18, S0).
//
// Two sellers, two tables, one question. `marketOpenFor(provider, …)` is what an eligibility check
// asks: "is this buyer's cell open for the provider this sale goes to?". Paddle answers from
// MOR_MARKETS (Paddle is the seller and decides the tax); Stripe answers from the rule below, because
// there WE are the seller, so the cell depends on our own VAT position:
//
//  - a CONSUMER in an EU member state      → open, Bulgarian VAT at 20% (the seller's own rate while
//                                            its cross-border B2C sales stay under the EUR 10,000
//                                            threshold; that threshold is counted by the console's
//                                            eligibility gate, thresholds.ts, not here);
//  - a CONSUMER outside the EU             → REFUSED (each such country would need its own tax
//                                            registration or a merchant of record);
//  - an ORGANIZATION in Bulgaria           → open, Bulgarian VAT at 20% (a domestic supply, with or
//                                            without a VAT number);
//  - an ORGANIZATION elsewhere in the EU   → open ONLY with a VAT number: the reverse charge (Art. 196
//                                            of Directive 2006/112/EC) rests on it; without one the
//                                            cell is refused, and an undeclared status is refused too;
//  - an ORGANIZATION outside the EU        → open, outside the scope of Bulgarian VAT (place of supply
//                                            abroad, ЗДДС Art. 21(2)).
//
// This file DECIDES NOTHING ABOUT WHETHER DIRECT SALES ARE LIVE. Whether Stripe card checkout may run
// at all is the console's `directCardCheckoutEnabled()` (lib/billing/provider/direct-card.ts), which
// stays off until the NRA e-shop registration exists. These cells only say which buyers a direct sale
// may serve once it is.

import {
	EU_MEMBER_STATES,
	PAYER_CAPACITIES,
	type PayerCapacity,
	SELLER_COUNTRY,
	vatIdStatusOf,
} from "./commerce";
import { MOR_MARKETS, matchMorMarketCell } from "./mor-markets";

/** The payment providers a sale can go through — the same ids as the console's `BILLING_PROVIDERS`. */
export type CommerceProvider = "stripe" | "paddle";

/** Who is the seller of record for a provider's sales. */
export type CommerceSeller = "alethia" | "paddle";

/** The seller of record for each provider: Stripe is our processor, Paddle resells. */
export const SELLER_FOR_PROVIDER: Readonly<Record<CommerceProvider, CommerceSeller>> = {
	stripe: "alethia",
	paddle: "paddle",
};

/** The standard Bulgarian VAT rate, in percent (ЗДДС Art. 66(1), point 1). */
export const BG_STANDARD_VAT_RATE_PERCENT = 20;

/**
 * How VAT applies to a direct sale in an open cell.
 *
 *  - `bg_vat` — Bulgarian VAT at the standard rate (a Bulgarian buyer, or an EU consumer).
 *  - `eu_reverse_charge` — no Bulgarian VAT; the EU business buyer accounts for it.
 *  - `outside_scope` — no Bulgarian VAT; the place of supply is outside the EU.
 */
export type DirectSaleVatTreatment = "bg_vat" | "eu_reverse_charge" | "outside_scope";

/** Which of the open direct-sale cells a buyer falls in. */
export type DirectSaleCellKind =
	| "eu_consumer"
	| "bg_organization"
	| "eu_organization_reverse_charge"
	| "non_eu_organization";

/**
 * Why a direct sale is refused to a buyer — a closed set.
 *
 *  - `country_missing` — no billing country, or not an ISO 3166-1 alpha-2 code.
 *  - `capacity_not_declared` — the buyer did not say whether it buys as a consumer or an organization.
 *  - `vat_status_not_declared` — an organization in another EU member state did not say whether it
 *    has a VAT number, which decides the cell.
 *  - `vat_id_required` — an organization in another EU member state has no VAT number; without it
 *    there is no reverse charge to rest the sale on.
 *  - `non_eu_consumer` — a consumer outside the EU, which the direct seller does not serve.
 */
export type DirectSaleRefusal =
	| "country_missing"
	| "capacity_not_declared"
	| "vat_status_not_declared"
	| "vat_id_required"
	| "non_eu_consumer";

/** An open direct-sale cell for one buyer. */
export interface DirectSaleCell {
	readonly kind: DirectSaleCellKind;
	/** ISO 3166-1 alpha-2, upper-case. */
	readonly country: string;
	readonly capacity: PayerCapacity;
	readonly vatTreatment: DirectSaleVatTreatment;
	/** The VAT rate charged, in percent; 0 when no Bulgarian VAT is charged. */
	readonly vatRatePercent: number;
}

/** The answer for one buyer: the open cell, or the closed-set reason it is refused. */
export type DirectSaleDecision =
	| { readonly open: true; readonly cell: DirectSaleCell }
	| { readonly open: false; readonly reason: DirectSaleRefusal };

/** The country as an upper-case alpha-2 code, or `null` when it is missing or not two letters. */
function normaliseCountry(country: string | null | undefined): string | null {
	if (!country) return null;
	const iso = country.trim().toUpperCase();
	return /^[A-Z]{2}$/.test(iso) ? iso : null;
}

/** An open cell, assembled from its parts. */
function openCell(
	kind: DirectSaleCellKind,
	country: string,
	capacity: PayerCapacity,
	vatTreatment: DirectSaleVatTreatment,
): DirectSaleDecision {
	const vatRatePercent = vatTreatment === "bg_vat" ? BG_STANDARD_VAT_RATE_PERCENT : 0;
	return { open: true, cell: { kind, country, capacity, vatTreatment, vatRatePercent } };
}

/**
 * The direct-sale cell (Alethia as the seller) for a buyer, or why there is none — the ONE rule for
 * Stripe-direct markets; see the header for the table. FAIL-CLOSED: a missing or malformed country,
 * an undeclared or unknown capacity, and an EU organization outside Bulgaria with an undeclared VAT
 * status are all refused, never guessed.
 *
 * @param vatIdGiven whether an organization gave a VAT number; `null`/omitted when undeclared.
 *   Ignored for a consumer.
 */
export function directSaleCell(
	country: string | null | undefined,
	capacity: PayerCapacity | null | undefined,
	vatIdGiven: boolean | null = null,
): DirectSaleDecision {
	const iso = normaliseCountry(country);
	if (iso === null) return { open: false, reason: "country_missing" };
	if (!capacity || !PAYER_CAPACITIES.includes(capacity)) {
		return { open: false, reason: "capacity_not_declared" };
	}
	const inEu = EU_MEMBER_STATES.includes(iso);
	if (capacity === "consumer") {
		return inEu
			? openCell("eu_consumer", iso, capacity, "bg_vat")
			: { open: false, reason: "non_eu_consumer" };
	}
	if (iso === SELLER_COUNTRY) return openCell("bg_organization", iso, capacity, "bg_vat");
	if (!inEu) return openCell("non_eu_organization", iso, capacity, "outside_scope");
	const status = vatIdStatusOf(vatIdGiven);
	if (status === null) return { open: false, reason: "vat_status_not_declared" };
	if (status === "not_given") return { open: false, reason: "vat_id_required" };
	return openCell("eu_organization_reverse_charge", iso, capacity, "eu_reverse_charge");
}

/** Whether a direct sale (Alethia as the seller) may serve this buyer — `directSaleCell(…).open`. */
export function directSaleMarketOpen(
	country: string | null | undefined,
	capacity: PayerCapacity | null | undefined,
	vatIdGiven: boolean | null = null,
): boolean {
	return directSaleCell(country, capacity, vatIdGiven).open;
}

/**
 * Whether this buyer's cell is open for a sale through `provider` — the question an eligibility check
 * asks once it knows which provider the sale goes to.
 *
 *  - `paddle` answers from MOR_MARKETS (empty today, so it refuses everyone); the VAT-number status is
 *    not consulted, because Paddle as the seller decides the buyer's tax treatment.
 *  - `stripe` answers from `directSaleCell`.
 *
 * It says only whether the CELL is open. Whether Stripe card checkout is switched on at all, Terms
 * acceptance, and the seller-side thresholds are separate checks, made elsewhere.
 */
export function marketOpenFor(
	provider: CommerceProvider,
	country: string | null | undefined,
	capacity: PayerCapacity | null | undefined,
	vatIdGiven: boolean | null = null,
): boolean {
	switch (provider) {
		case "paddle":
			return matchMorMarketCell(MOR_MARKETS, country, capacity) !== undefined;
		case "stripe":
			return directSaleMarketOpen(country, capacity, vatIdGiven);
	}
}
