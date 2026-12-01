// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tax half of every Stripe object the console creates to take money: hosted Checkout, the three
// subscription mints (org plan, AI plan, new-org plan) and the credit-pack invoice. One module, so the
// five call sites in app/server/actions/billing.ts cannot drift apart on what a direct Stripe sale
// sends for tax.
//
// WHAT STRIPE DOES WITH IT. Alethia is the seller (Stripe-direct, Наредба Н-18 route). Stripe Tax
// works out the tax from three things this console controls:
//   · the account: a domestic BG registration with the small-seller scheme, the head office, and the
//     account tax ID BG208913663 (scripts/stripe-setup.ts declares all three; `stripe:check` reports
//     drift);
//   · the customer: its billing address (written by `preparePaidOrder` before any mint, and required
//     on hosted Checkout here) and its tax ID (the VAT number from the payer declaration);
//   · `automatic_tax: { enabled: true }` on the object, which this module adds.
// The buyer cells then come out of Stripe Tax, not out of code here:
//   · EU consumer (incl. BG): 20% BG VAT. Small-seller scheme, so the origin rate, not the buyer's
//     country's (no OSS while EU cross-border B2C stays under EUR 10,000 a year).
//   · EU business with a VAT number on the customer: reverse charge (0%) outside BG; 20% in BG.
//   · Non-EU business: outside the scope of EU VAT, no tax.
//   · Non-EU consumer: refused before Stripe is asked (lib/billing/eligibility.ts), never reaches here.
//
// THE SWITCH. All of it is behind `isStripeTaxEnabled()` (`STRIPE_TAX_ENABLED=true`): `automatic_tax`
// on an account without an active Stripe Tax configuration makes Stripe refuse the create, so a test
// environment that has not run `stripe:setup --apply` keeps selling untaxed in test mode. A LIVE direct
// card sale must never run with it off; that rule belongs to the direct-checkout gate
// (`directCardCheckoutEnabled()`, lane S0), which has to require this flag.

import { EU_MEMBER_STATES } from "@repo/legal/commerce";
import type { SupportedCurrency } from "@repo/plan-catalog";
import type Stripe from "stripe";
import { isStripeTaxEnabled } from "@/lib/billing/config";
import { TAX_BEHAVIOR_BY_CURRENCY } from "@/lib/billing/stripe-tax-behavior";

/** True for a two-letter country code in the EU, after trimming and upper-casing. */
function isEuCountry(country: string | null | undefined): boolean {
	const iso = country?.trim().toUpperCase() ?? "";
	return iso.length === 2 && EU_MEMBER_STATES.includes(iso);
}

/**
 * Whether hosted Checkout may show its own tax-ID field to this buyer.
 *
 * ON for a buyer declared outside the EU: a business there gets its tax ID on the invoice, and no
 * EU VAT turns on it. OFF for an EU buyer, and for a buyer with no declared country (fail-closed).
 * In the EU a VAT number decides between 20% and reverse charge, so it has exactly one way in: the
 * payer declaration, where the number is checked against VIES before the sale and then put on the
 * customer (`preparePaidOrder`). Checkout hides its field anyway once the customer carries a tax ID,
 * so for the EU business that declared one this changes nothing; what it stops is an EU consumer who
 * declared NO number typing one into Checkout, unchecked, and turning a 20% sale into a reverse-charge
 * one.
 */
export function checkoutMayCollectTaxId(billingCountry: string | null | undefined): boolean {
	const iso = billingCountry?.trim().toUpperCase() ?? "";
	return iso.length === 2 && !isEuCountry(iso);
}

/** The tax params of a hosted Checkout session; empty while Stripe Tax is off. */
export type CheckoutTaxParams = Pick<
	Stripe.Checkout.SessionCreateParams,
	"automatic_tax" | "billing_address_collection" | "tax_id_collection" | "customer_update"
>;

/**
 * The tax params for a subscription-mode Checkout session for a buyer declared in `billingCountry`:
 * automatic tax, a REQUIRED billing address (Stripe Tax places the sale by it), the customer's name and
 * address updated from the session so later invoices carry them, and the tax-ID field where
 * `checkoutMayCollectTaxId` allows it.
 */
export function checkoutTaxParams(billingCountry: string | null | undefined): CheckoutTaxParams {
	if (!isStripeTaxEnabled()) return {};
	return {
		automatic_tax: { enabled: true },
		billing_address_collection: "required",
		tax_id_collection: { enabled: checkoutMayCollectTaxId(billingCountry) },
		customer_update: { name: "auto", address: "auto" },
	};
}

/**
 * The tax params of a subscription mint (org plan, AI plan, new-org plan); empty while Stripe Tax is
 * off. The customer already carries the declared address and any recordable VAT number, so automatic
 * tax is all the subscription itself needs, and it applies to every invoice the subscription raises.
 */
export function subscriptionTaxParams(): Pick<Stripe.SubscriptionCreateParams, "automatic_tax"> {
	return isStripeTaxEnabled() ? { automatic_tax: { enabled: true } } : {};
}

/** The tax params of a one-off invoice (the credit pack); empty while Stripe Tax is off. */
export function invoiceTaxParams(): Pick<Stripe.InvoiceCreateParams, "automatic_tax"> {
	return isStripeTaxEnabled() ? { automatic_tax: { enabled: true } } : {};
}

/**
 * The tax behaviour of a credit pack's invoice line, or nothing while Stripe Tax is off. A pack is an
 * ad-hoc USD amount, not a catalog price, but it follows the same rule as TAX_BEHAVIOR_BY_CURRENCY
 * (lib/billing/stripe-tax-behavior.ts): the amount EXCLUDES tax for every buyer. An EU consumer pays
 * the pack amount plus VAT; an EU business under reverse charge and a non-EU business pay the pack
 * amount. The behaviour therefore does not depend on the buyer.
 */
export function creditPackLineTaxParams(): Pick<Stripe.InvoiceItemCreateParams, "tax_behavior"> {
	if (!isStripeTaxEnabled()) return {};
	return { tax_behavior: TAX_BEHAVIOR_BY_CURRENCY.usd };
}

/** The buyer facts a currency or tax-location decision reads: the declared capacity and country. */
export interface DeclaredBuyer {
	/** `consumer` or `organization` as declared; anything else (or nothing) is not a consumer. */
	readonly capacity: string | null | undefined;
	readonly billingCountry: string | null | undefined;
}

/** Whether the buyer is a CONSUMER declared in an EU member state (Bulgaria included). */
function isEuConsumer(buyer: DeclaredBuyer): boolean {
	return buyer.capacity === "consumer" && isEuCountry(buyer.billingCountry);
}

/**
 * The currency a Stripe subscription (or hosted Checkout) for this buyer is created in. An EU CONSUMER
 * is PINNED TO EUR while Stripe Tax is on, whatever was requested: the EUR price option is tax-
 * INCLUSIVE and the USD price tax-EXCLUSIVE (stripe-tax-behavior.ts), and a consumer must be shown the
 * total including VAT (Directive 2011/83/EU art. 6(1)(e)), which only the EUR price is. Every other
 * buyer keeps the requested currency: a business may be quoted net, and outside the EU no VAT is due.
 * With Stripe Tax off no tax is charged in either currency, so nothing is pinned.
 */
export function pinnedSaleCurrency(buyer: DeclaredBuyer, requested: SupportedCurrency): SupportedCurrency {
	if (!isStripeTaxEnabled()) return requested;
	return isEuConsumer(buyer) ? "eur" : requested;
}

/**
 * The hosted Checkout `currency` param for this buyer: `"eur"` when `pinnedSaleCurrency` pins it,
 * nothing otherwise (Checkout then picks among the price's currency options as before).
 */
export function checkoutCurrencyParams(buyer: DeclaredBuyer): Pick<Stripe.Checkout.SessionCreateParams, "currency"> {
	if (!isStripeTaxEnabled() || !isEuConsumer(buyer)) return {};
	return { currency: "eur" };
}

/** Countries where Stripe Tax needs a postal code, not only the country, to place a customer. */
const POSTAL_CODE_REQUIRED: readonly string[] = ["US", "CA"];

/** A customer address as far as Stripe Tax's location check reads it. */
export interface TaxLocationAddress {
	readonly country?: string | null;
	readonly postal_code?: string | null;
}

/**
 * Whether Stripe Tax can place a customer with this address. Stripe refuses to create a subscription
 * with automatic tax for a customer whose tax location is invalid (`customer_tax_location_invalid`):
 * a country is enough everywhere except the US and Canada, which also need a postal code.
 */
export function hasStripeTaxLocation(address: TaxLocationAddress | null | undefined): boolean {
	const country = address?.country?.trim().toUpperCase() ?? "";
	if (country.length !== 2) return false;
	if (!POSTAL_CODE_REQUIRED.includes(country)) return true;
	return (address?.postal_code?.trim() ?? "") !== "";
}

/**
 * The tax params of the card-less Pro TRIAL's subscription; empty while Stripe Tax is off. Stripe
 * accepts automatic tax on a trialing subscription only when the customer can be placed
 * (`hasStripeTaxLocation`), and it then applies to every invoice the subscription raises — including
 * the first one when the trial converts, which is what this exists for (a trial minted without it
 * converted into an untaxed invoice). A customer that cannot be placed (a US or Canadian customer with
 * no postal code) gets none: those buyers are outside the scope of EU VAT, so no tax is due on their
 * invoice either way, and refusing the trial for a missing postal code would be refusing it for nothing.
 */
export function trialTaxParams(
	address: TaxLocationAddress | null | undefined,
): Pick<Stripe.SubscriptionCreateParams, "automatic_tax"> {
	if (!isStripeTaxEnabled() || !hasStripeTaxLocation(address)) return {};
	return { automatic_tax: { enabled: true } };
}
