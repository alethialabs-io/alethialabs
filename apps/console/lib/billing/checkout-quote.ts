// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The order summary every Stripe purchase surface shows beside the Payment Element — net, VAT, total
// and, for a plan, what each month charges after this one.
//
// THE FIGURES ARE STRIPE'S INVOICE, NEVER A CATALOG PRICE OF OURS. Every card checkout confirms the
// PaymentIntent of an invoice that is already FINALISED when its client secret leaves the server (the
// three subscription mints and the credit-pack invoice, app/server/actions/billing.ts), and Stripe Tax
// computed that invoice's VAT from the customer's address and tax ID. So the amounts read here are the
// amounts the card will be charged, to the cent. A summary built from the catalog would be the net
// price with a VAT line we guessed — and a guessed VAT line on a checkout is the one figure a buyer
// is entitled to rely on (Directive 2011/83/EU art. 6(1)(e)).
//
// PRICES ARE VAT-EXCLUSIVE (founder ruling 2026-12-01, lib/billing/stripe-tax-behavior.ts): the net is
// the list price, the VAT is added as its own line, and the total is what is charged.

import { type Money, money } from "@repo/format";

/** What a checkout charges, read off the invoice the card confirms. */
export interface CheckoutQuote {
	/** The invoice before tax (after any discount) — the list price. */
	net: Money;
	/** The tax Stripe Tax added: 20% BG VAT, 0% under reverse charge, nothing outside the EU. */
	tax: Money;
	/** What the card is charged now. */
	total: Money;
	/**
	 * The interval this charge repeats on — `"month"` for a plan, null for a one-time purchase (a credit
	 * pack). A plan's first invoice is a full period, so each renewal charges the same `total` while the
	 * seats and the buyer's tax treatment stay as they are.
	 */
	renews: "month" | null;
}

/** The invoice fields a quote is read from — what every mint's expanded `latest_invoice` carries. */
interface QuotableInvoice {
	total?: number | null;
	total_excluding_tax?: number | null;
	currency?: string | null;
}

/**
 * The quote for a finalised invoice, or null when the invoice does not carry its totals (a Stripe
 * answer that should not happen; the surface then says the tax is shown on the invoice rather than
 * printing a figure it does not have). An invoice with no `total_excluding_tax` has no tax on it.
 */
export function quoteFromInvoice(invoice: QuotableInvoice | null | undefined, renews: "month" | null): CheckoutQuote | null {
	if (!invoice || typeof invoice.total !== "number" || !invoice.currency) return null;
	const currency = invoice.currency;
	const net = typeof invoice.total_excluding_tax === "number" ? invoice.total_excluding_tax : invoice.total;
	return {
		net: money(net, currency),
		tax: money(invoice.total - net, currency),
		total: money(invoice.total, currency),
		renews,
	};
}

/**
 * The VAT rate the quote implies, as a whole percent (20 for BG VAT), or null when there is no net to
 * divide by. Whole percent because Stripe rounds the tax per line to the minor unit, so 20% of €29.00
 * reads back as exactly 20 while a fractional reading would only show that rounding.
 */
export function vatPercent(quote: CheckoutQuote): number | null {
	if (quote.net.minor <= 0) return null;
	return Math.round((quote.tax.minor / quote.net.minor) * 100);
}
