// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Art. 113-114 ЗДДС checks a paid Stripe invoice must pass BEFORE a фактура number is taken
// (#7368). Each one runs ahead of the counter, so an invoice that could only produce a non-compliant
// document never spends a number in the gap-free series (lib/db/schema/factura.ts):
//  - the recipient's name, address and identification number are on the Stripe invoice (Art. 114(1));
//  - a no-VAT ground is ruled for the supplier's VAT status (Art. 113(9) while unregistered);
//  - Stripe charged no VAT, because an unregistered supplier may not show any (Art. 113(9)).
// Once the supplier is registered on the payment's date (vat-treatment.ts `registeredOn`), the last two become the
// registered checks in issue.ts: a VAT treatment is decided per buyer (vat-treatment.ts), and the
// tax Stripe charged must be the tax that treatment owes (`vatMatches`). A consumer's фактура needs
// the name and address but no identification number (`missingRecipientDetails` with `consumer`).
// The number's own shape is checked too, on the way out, by `isLegalInvoiceNumber`.
// Server-only.

import { LEGAL_ENTITY } from "@repo/legal/entity";
import type Stripe from "stripe";

/** The ground printed on a фактура by a supplier not registered under the VAT Act (Art. 113(9)). */
export const NO_VAT_GROUND_UNREGISTERED = "чл. 113, ал. 9 ЗДДС";

/** The Art. 114(1), point 2 shape: a ten-digit number of Arabic digits only. */
const LEGAL_INVOICE_NUMBER = /^[0-9]{10}$/;

/**
 * Why no compliant фактура exists for an invoice. Every one of them but `not_supplier` leaves the
 * invoice pending.
 *  - `not_supplier`: this is not Alethia's hosted instance, which alone issues фактури; none is owed
 *    here, so the invoice is mirrored with no фактура status and nothing retries or alerts.
 *  - `no_invoice_id`: the Stripe invoice has no id to key the фактура on.
 *  - `recipient_incomplete`: the recipient's name, address or identification number is missing.
 *  - `no_ground_ruling`: no ground is ruled for this supplier's VAT status (only "unregistered" is).
 *  - `vat_charged`: the Stripe invoice carries tax, which an unregistered supplier may not show
 *    (a payment dated before the registration).
 *  - `no_vat_treatment`: the supplier is registered, but no treatment can be decided for the buyer
 *    (no VAT number of its own to print, or a consumer outside the EU).
 *  - `vat_mismatch`: the tax Stripe charged is not the tax the decided treatment owes (Stripe Tax is
 *    off, or it read the buyer differently); the money taken and the document would disagree.
 *  - `vies_invalid`: the reverse charge was applied, but VIES says the buyer's VAT number is invalid.
 *  - `vies_unavailable`: the reverse charge was applied, VIES gave no answer, and the same number was
 *    never confirmed valid before (no earlier фактура, no Stripe-verified tax id). The document is
 *    HELD: the sweeper asks VIES again every hour inside the Art. 113(4) five days and pages the
 *    operator from day 3.
 *  - `no_eshop_number`: a card payment needs the чл. 52о data and no NRA e-shop number is configured.
 *  - `no_payment_reference`: a card payment needs its transaction reference and Stripe gave none.
 *  - `no_rate`: the invoice is not in EUR and no ECB rate could be had for the chargeable date.
 *  - `store_failed`: the number and document could not be saved (nothing was issued).
 *  - `pdf_failed`: the фактура is issued (number and snapshot saved) but its PDF could not be
 *    rendered or stored yet; a replay renders it from the snapshot.
 *  - `pdf_integrity`: the stored PDF does not match the SHA-256 recorded when it was issued.
 */
export type FacturaFailure =
	| "not_supplier"
	| "no_invoice_id"
	| "recipient_incomplete"
	| "no_ground_ruling"
	| "vat_charged"
	| "no_vat_treatment"
	| "vat_mismatch"
	| "vies_invalid"
	| "vies_unavailable"
	| "no_eshop_number"
	| "no_payment_reference"
	| "no_rate"
	| "store_failed"
	| "pdf_failed"
	| "pdf_integrity";

/** The Stripe invoice fields the фактура is built from (a full `Stripe.Invoice` satisfies it). */
export type FacturaSource = Pick<
	Stripe.Invoice,
	| "id"
	| "number"
	| "currency"
	| "customer_name"
	| "customer_address"
	| "customer_tax_ids"
	| "total"
	| "total_excluding_tax"
	| "status_transitions"
> &
	Partial<Pick<Stripe.Invoice, "amount_paid" | "total_discount_amounts" | "customer">> & {
		lines?: { data: FacturaSourceLine[] } | null;
	};

/** The Stripe invoice-line fields a фактура line is built from. */
export type FacturaSourceLine = Pick<Stripe.InvoiceLineItem, "description" | "amount" | "quantity"> & {
	period?: { start: number; end: number } | null;
	/** Stripe's taxes on the line: an `inclusive` one is inside `amount` and is taken out of the net. */
	taxes?: Pick<Stripe.InvoiceLineItem.Tax, "amount" | "tax_behavior">[] | null;
};

/** The supplier fact the no-VAT ground depends on (`LEGAL_ENTITY` satisfies it). */
export interface SupplierVatStatus {
	vatRegistered: boolean;
}

/** True when `value` is an Art. 114(1), point 2 invoice number: exactly ten Arabic digits. */
export function isLegalInvoiceNumber(value: string | null | undefined): value is string {
	return typeof value === "string" && LEGAL_INVOICE_NUMBER.test(value);
}

/**
 * The no-VAT ground a фактура must state for this supplier, or null when none is ruled.
 * Every cell the company can open without a registration sells as a supplier not registered under
 * the VAT Act, so the ground is Art. 113(9) in each of them (TAX_MARKET_PRECONDITIONS.md §3.2,
 * §3.4-§3.7). A registered supplier needs a per-cell ground (reverse charge under Art. 114(4) for an
 * EU business, §3.3) that nobody has ruled on, so it gets null and the invoice stays pending.
 */
export function noVatGround(supplier: SupplierVatStatus = LEGAL_ENTITY): string | null {
	return supplier.vatRegistered ? null : NO_VAT_GROUND_UNREGISTERED;
}

/**
 * The Art. 114(1) recipient details missing from a Stripe invoice: the name, the address (street,
 * city and country), and an identification number (a VAT or register number in `customer_tax_ids`).
 * Empty when all are present.
 *
 * With `consumer` (a registered supplier's фактура to a buyer who gave no tax id), the name and the
 * full address are required and the identification number is not: ЗДДС чл. 114, ал. 1, т. 7 asks for
 * "име и адрес на получателя" with no consumer exception (the чл. 114, ал. 7 relief for documents up
 * to EUR 100 drops т. 12, 14 and 15, not т. 7), so a country alone is not enough. A non-taxable person
 * has no identification number to print, and none is asked for (no ЕГН). Every Stripe purchase path
 * puts the address on the customer before the invoice is finalised (lib/billing/paid-order.ts
 * `preparePaidOrder`, `requireCustomerBillingAddress`; Checkout's `billing_address_collection:
 * "required"`). Research: stripe-direct-open-questions-2026-12.md §10.
 */
export function missingRecipientDetails(
	inv: Pick<FacturaSource, "customer_name" | "customer_address" | "customer_tax_ids">,
	opts: { consumer?: boolean } = {},
): string[] {
	const missing: string[] = [];
	if (!inv.customer_name?.trim()) missing.push("name");
	const addr = inv.customer_address;
	if (!addr?.line1?.trim() || !addr.city?.trim() || !addr.country?.trim()) missing.push("address");
	if (opts.consumer) return missing;
	const hasId = (inv.customer_tax_ids ?? []).some((t) => Boolean(t.value?.trim()));
	if (!hasId) missing.push("identification number");
	return missing;
}

/**
 * True when Stripe charged tax on the invoice: its total differs from its total before tax. Stripe
 * omits `total_excluding_tax` on some objects; then there is nothing to compare and no tax is read.
 */
export function vatCharged(inv: Pick<FacturaSource, "total" | "total_excluding_tax">): boolean {
	return inv.total_excluding_tax !== null && inv.total_excluding_tax !== undefined
		? inv.total !== inv.total_excluding_tax
		: false;
}

/** The tax Stripe charged on the invoice, in minor units (0 when it states no net to compare). */
export function stripeTaxMinor(inv: Pick<FacturaSource, "total" | "total_excluding_tax">): number {
	return inv.total_excluding_tax !== null && inv.total_excluding_tax !== undefined ? inv.total - inv.total_excluding_tax : 0;
}

/**
 * True when Stripe's tax is the tax owed at `ratePercent` on the invoice's net, to within one minor
 * unit per line: Stripe Tax rounds each line, the document's expectation rounds the total. At 0%
 * nothing may be charged at all.
 */
export function vatMatches(stripeTax: number, expected: number, ratePercent: number, lineCount: number): boolean {
	if (ratePercent === 0) return stripeTax === 0;
	return Math.abs(stripeTax - expected) <= Math.max(1, lineCount);
}
