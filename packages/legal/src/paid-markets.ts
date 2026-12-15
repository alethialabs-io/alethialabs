// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The list of cells paid conversion is open for, and nothing else (#7320, EA-1).
//
// It lives in its own file so that opening a cell is a one-file diff that changes no rule: the
// types, the matching and the reasons stay in commerce.ts and launch.ts, and a review of this file
// reads only "which cells, on what evidence". `commerce.ts` re-exports it, so every existing import
// of `PAID_MARKETS` from `@repo/legal/commerce` keeps working.

import type { PaidMarketCell } from "./commerce";

// ── The evidence, per kind of cell ──────────────────────────────────────────────────────────────
//
// One string per kind of cell, because the cells of one kind rest on the same facts. Each names the
// four conditions of `docs/legal/PAID_MARKETS.md` in order: tax, Stripe, contractual, commercial
// rights. What none of them can say is that the facts are TRUE: that is the record and a person.

/** The facts every cell below shares, said once. */
const SHARED =
	"Paid go-live 2027-01-01 (founder ruling 2026-12-01): ALETHIA LABS sells directly, Stripe is its " +
	"card processor. Tax: VAT-registered under ЗДДС чл. 100, ал. 1 as BG208913663 from " +
	"2026-12-01; Stripe Tax required (STRIPE_TAX_ENABLED). Stripe: live direct card checkout only " +
	"behind STRIPE_CARD_CHECKOUT, the NRA e-shop registration (Наредба Н-18, NRA_ESHOP_NUMBER equal to " +
	"LEGAL_ENTITY.eShopRegistrationNumber) and the first sale day (apps/console/lib/billing/provider/" +
	"direct-card.ts). Contractual: Terms 2026-12-07, en and bg-BG, sealed in documents.ts.";

/** An individual in an EU member state: Bulgarian VAT under the EUR 10,000 Art. 59c threshold. */
const EU_CONSUMER =
	`${SHARED} Cell: EU consumer, Bulgarian VAT at 20% while cross-border B2C sales stay under the ` +
	"EUR 10,000 threshold, counted by the purchase gate (thresholds.ts; TAX_MARKET_PRECONDITIONS.md " +
	"§2.2, §3.5, §10). Consumer rights 2026-12-15, en and bg-BG, sealed; withdrawal accounting, the " +
	"payment-obligation button and the order confirmation implemented (commerce.ts); ADR bodies in CONSUMER_ADR.";

/** A business in Bulgaria, with or without a VAT number: a domestic supply. */
const BG_ORGANIZATION =
	`${SHARED} Cell: business in Bulgaria, a domestic supply at Bulgarian VAT 20% with or without a ` +
	"VAT number (TAX_MARKET_PRECONDITIONS.md §3.2, §10).";

/** A business elsewhere in the EU that gives a VAT number: the reverse charge. */
const EU_ORGANIZATION_VAT_NUMBER =
	`${SHARED} Cell: business in another EU member state giving a VIES-valid VAT number, reverse ` +
	"charge under Art. 196 of Directive 2006/112/EC on the seller's own registration " +
	"(TAX_MARKET_PRECONDITIONS.md §3.3, §10).";

/** A business in the United States: outside the scope of Bulgarian VAT. */
const US_ORGANIZATION =
	`${SHARED} Cell: business in the US, outside the scope of Bulgarian VAT (ЗДДС чл. 21(2)); the ` +
	"buyer's state is captured and its economic-nexus threshold counted by the purchase gate " +
	"(thresholds.ts; TAX_MARKET_PRECONDITIONS.md §2.3, §3.6, §10).";

/**
 * The country × capacity (× VAT-number status) cells paid conversion is enabled for.
 *
 * OPENED FOR THE PAID GO-LIVE ON 2027-01-01. The cells are exactly the direct-sale cells
 * (`directSaleCell` in commerce.ts) inside the decided markets (`DECIDED_MARKET_COUNTRIES` in
 * launch.ts), less Canada:
 *
 *  - an individual (`consumer`) in each of the 27 EU member states;
 *  - a business (`organization`) in Bulgaria, with or without a VAT number;
 *  - a business in each of the other 26 member states that gives a VAT number (`vatId: "given"`);
 *    one without a VAT number is not sold to (`vat_id_required`), there is no reverse charge to rest
 *    the sale on;
 *  - a business in the United States.
 *
 * NOT opened, and each a decision of its own: a US individual (the direct-sale rule refuses every
 * consumer outside the EU, and the US auto-renewal rules are not established,
 * TAX_MARKET_PRECONDITIONS.md §3.6), and Canada in either capacity (provincial thresholds are
 * recorded as blocking, §3.7; launch.ts reads it as `subnational_thresholds_unresolved`).
 * `commerce.test.ts` holds the list to exactly this shape.
 *
 * A cell here opens NO LIVE SALE BY ITSELF. The console's purchase gate reads it only while a live
 * direct card sale is configured — the switch, the NRA e-shop number, Stripe Tax and the first sale
 * day (`directCardCheckoutConfigured`, apps/console/lib/billing/eligibility.ts) — so the instant the
 * checkout and the card-less trial open is still the runtime configuration's, never this merge's.
 *
 * A cell may be added ONLY when all four conditions of `docs/legal/PAID_MARKETS.md` hold, and the
 * evidence string must say which:
 *
 *  1. **Tax** — a registration that covers the sale, or a documented basis for charging none, and
 *     the product's tax code named.
 *  2. **Stripe** — the account is live (not test), enabled for that country's payment methods, with
 *     the tax and invoicing settings the sale needs.
 *  3. **Contractual** — Terms, and for `consumer` cells the consumer-rights disclosures, published
 *     in a language the market requires, at a version whose hash is sealed (see documents.ts).
 *  4. **Commercial rights** — for `consumer` cells: the withdrawal, confirmation and ADR duties are
 *     implemented AND the ADR body named in CONSUMER_ADR is the correct one for that country.
 *
 * **The VAT-number dimension.** An `organization` cell may carry `vatId`:
 *
 *  - `vatId: "not_given"` opens only buyers who declared that they have no VAT number.
 *  - `vatId: "given"` opens only buyers who gave one. Outside Bulgaria in the EU that sale needs the
 *    seller's own registration (`docs/legal/TAX_MARKET_PRECONDITIONS.md` §3.3), which exists from
 *    2026-12-01.
 *  - no `vatId` opens both. For an EU business outside Bulgaria the buyer must still have DECLARED
 *    a status: an undeclared one is refused (`paidMarketEnabled`).
 *
 * `vatId` belongs on `organization` cells only. A `consumer` cell carrying one never matches.
 *
 * Written out cell by cell, not derived: a review reads exactly what is open, and the programme
 * rollup (scripts/programme-rollup.mjs, predicate B5) reads this declaration as text.
 */
export const PAID_MARKETS: readonly PaidMarketCell[] = [
	// Individuals in the 27 EU member states.
	{ country: "AT", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "BE", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "BG", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "CY", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "CZ", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "DE", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "DK", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "EE", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "ES", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "FI", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "FR", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "GR", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "HR", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "HU", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "IE", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "IT", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "LT", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "LU", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "LV", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "MT", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "NL", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "PL", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "PT", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "RO", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "SE", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "SI", capacity: "consumer", evidence: EU_CONSUMER },
	{ country: "SK", capacity: "consumer", evidence: EU_CONSUMER },

	// Businesses in Bulgaria, with or without a VAT number.
	{ country: "BG", capacity: "organization", evidence: BG_ORGANIZATION },

	// Businesses in the other 26 member states that give a VAT number (reverse charge).
	{ country: "AT", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "BE", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "CY", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "CZ", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "DE", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "DK", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "EE", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "ES", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "FI", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "FR", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "GR", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "HR", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "HU", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "IE", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "IT", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "LT", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "LU", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "LV", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "MT", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "NL", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "PL", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "PT", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "RO", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "SE", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "SI", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },
	{ country: "SK", capacity: "organization", vatId: "given", evidence: EU_ORGANIZATION_VAT_NUMBER },

	// Businesses in the United States.
	{ country: "US", capacity: "organization", evidence: US_ORGANIZATION },
];
