// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Наредба Н-18 e-shop data a Stripe фактура carries (чл. 3, ал. 17; чл. 52о). A shop that takes
// card payments without a fiscal device must give the customer, at the time of every card payment, a
// document with the чл. 52о, ал. 1 data; a фактура that carries the т. 3-6 data replaces it
// (чл. 52о, ал. 3). So every Stripe фактура of a registered supplier for a card payment carries:
//   т. 3  the unique customer order number           → `orderNumberOf` (the Stripe invoice id)
//   т. 4  the reference of the financial transaction  → the Stripe PaymentIntent id
//   т. 5  per line the tax group, and the payment method (the lines' tax groups are in snapshot.ts)
//   т. 6  a QR code under Прил. 18а                   → `qrPayload`, `QR_FIELD_ORDER`
// plus the e-shop's NRA number, which the QR code starts with. The research behind every choice
// here is management spec/features/beta-2027-01-31/research/stripe-direct-n18-2026-12.md §1.3.
// Pure, with no server import: snapshot.ts builds on it and runs under plain tsx (lib/billing/nra/demo.ts).
// The Stripe client is passed in (issue.ts wires the console's).

import type Stripe from "stripe";
import type { FacturaEshopDocument } from "@/types/jsonb.types";
import { minorToDecimal } from "./export";

/**
 * The environment variable holding the e-shop's NRA number, received by email after the Прил. 33
 * registration. The checkout lane (S0) owns the config surface for it; this accessor reads the same
 * variable so the фактура does not depend on that lane landing first, and moves onto its accessor
 * once it has.
 */
export const ESHOP_NUMBER_ENV = "NRA_ESHOP_NUMBER";

/** The NRA e-shop number's shape as far as it is known: at most 10 characters (`e_shop_n` in the XSD). */
const ESHOP_NUMBER = /^[0-9A-Za-z-]{1,10}$/;

/** The e-shop's NRA number, or null when none (or a malformed one) is configured. */
export function eshopNumber(env: { readonly [name: string]: string | undefined } = process.env): string | null {
	const value = env[ESHOP_NUMBER_ENV]?.trim() ?? "";
	return ESHOP_NUMBER.test(value) ? value : null;
}

/**
 * The unique customer order number (чл. 52о, ал. 1, т. 3) of a Stripe invoice: its id. It is unique
 * across the account, never reused, present on every invoice from creation, and is what the Прил. 38
 * monthly file will report as `ord_n`. Stripe's own invoice number (`OQDLWV3B-0031`) is also unique,
 * but it is printed separately as a reference and is null on a draft.
 */
export function orderNumberOf(inv: { id: string }): string {
	return inv.id;
}

/**
 * The QR code's fields, in the order they are encoded, separated by `QR_SEPARATOR` (Прил. 18а).
 *
 * THE ONE DOCUMENTED CONSTANT, pending the accountant's (or the NRA's) ruling. The ordinance text
 * reads "<shop no>*< >*<order no>*<transaction ref>*<date>*<time>*<total>", with a stray empty field
 * after the shop number. The shipped e-shop plugins (Bulgarisation for WooCommerce) emit six fields
 * with no empty slot, and the research recommends doing the same. If the ruling is the seven-field
 * reading, insert `"empty"` after `"eshopNumber"` here and nowhere else: `qrPayload` renders an
 * `"empty"` field as the empty string.
 */
export const QR_FIELD_ORDER = [
	"eshopNumber",
	"orderNumber",
	"transactionReference",
	"date",
	"time",
	"totalEur",
] as const satisfies readonly (keyof QrFields | "empty")[];

/** The separator between QR fields (Прил. 18а). */
export const QR_SEPARATOR = "*";

/** The values the QR code encodes. */
export interface QrFields {
	eshopNumber: string;
	orderNumber: string;
	transactionReference: string;
	/** YYYY-MM-DD in Sofia. */
	date: string;
	/** HH:MM:SS (24-hour, zero-padded) in Sofia. */
	time: string;
	/** The sale's total in EUR, e.g. "66.00". */
	totalEur: string;
}

/** Printable ASCII: where ISO/IEC 8859-5, the encoding Прил. 18а names, and ASCII agree byte for byte. */
const ASCII = /^[\x20-\x7e]*$/;

/**
 * The text the QR code encodes. Throws when a field holds the separator or a character outside
 * printable ASCII: every field is an id, a date or a number, so either would be a bug upstream, and
 * the code must not encode something the ordinance's ISO/IEC 8859-5 reading could differ on.
 */
export function qrPayload(fields: QrFields): string {
	const order: readonly (keyof QrFields | "empty")[] = QR_FIELD_ORDER;
	const values = order.map((k) => (k === "empty" ? "" : fields[k]));
	for (const v of values) {
		if (v.includes(QR_SEPARATOR) || !ASCII.test(v)) {
			throw new Error(`a QR field holds a character Прил. 18а cannot carry: ${JSON.stringify(v)}`);
		}
	}
	return values.join(QR_SEPARATOR);
}

/** The payment moment in Sofia, as the document and the QR code print it. */
export function sofiaDateTime(d: Date): { date: string; time: string } {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Sofia",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	}).formatToParts(d);
	const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "00";
	return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}:${get("second")}` };
}

/** The payment a Stripe invoice was paid with, as the e-shop document needs it. */
export interface PaymentFacts {
	/** The PaymentIntent id (`pi_…`), or the charge id for a charge with no PaymentIntent. */
	transactionReference: string;
	/** Stripe's payment method type, e.g. `card`. */
	methodType: string;
	/** The card brand, when the method is a card. */
	cardBrand: string | null;
	/** The card's last four digits, when the method is a card. */
	cardLast4: string | null;
}

/** Looks up the payment of a paid Stripe invoice; null when none is found. Throws on a Stripe error. */
export type PaymentLookup = (stripeInvoiceId: string) => Promise<PaymentFacts | null>;

/** The charge fields the lookup reads (a `Stripe.Charge` satisfies it). */
interface ChargeLike {
	id: string;
	payment_method_details: {
		type: string;
		card?: { brand: string | null; last4: string | null } | null;
	} | null;
}

/** The invoice-payment fields the lookup reads (a `Stripe.InvoicePayment` satisfies it). */
export interface InvoicePaymentLike {
	status: string;
	payment: {
		payment_intent?: string | { id: string; latest_charge: string | ChargeLike | null };
		charge?: string | ChargeLike;
	};
}

/** The Stripe call `stripePaymentLookup` makes, as a structural type a test double can satisfy. */
export interface InvoicePaymentsReader {
	invoicePayments: {
		list(params: Pick<Stripe.InvoicePaymentListParams, "invoice" | "status" | "limit" | "expand">): Promise<{
			data: InvoicePaymentLike[];
		}>;
	};
}

/** The method facts of a charge. */
function chargeFacts(charge: ChargeLike | string | null | undefined): Omit<PaymentFacts, "transactionReference"> {
	const details = typeof charge === "object" && charge ? charge.payment_method_details : null;
	return {
		methodType: details?.type ?? "card",
		cardBrand: details?.card?.brand ?? null,
		cardLast4: details?.card?.last4 ?? null,
	};
}

/**
 * The payment of a paid Stripe invoice, from its invoice payments (the invoice itself names no
 * payment in this API version). One call, with the PaymentIntent and its charge expanded.
 */
export function stripePaymentLookup(stripe: InvoicePaymentsReader): PaymentLookup {
	return async (stripeInvoiceId) => {
		const list = await stripe.invoicePayments.list({
			invoice: stripeInvoiceId,
			status: "paid",
			limit: 10,
			expand: ["data.payment.payment_intent.latest_charge", "data.payment.charge"],
		});
		const paid = list.data.find((p) => p.status === "paid");
		if (!paid) return null;
		const pi = paid.payment.payment_intent;
		if (pi) {
			const id = typeof pi === "string" ? pi : pi.id;
			const charge = typeof pi === "string" ? null : pi.latest_charge;
			return { transactionReference: id, ...chargeFacts(charge) };
		}
		const charge = paid.payment.charge;
		if (charge) return { transactionReference: typeof charge === "string" ? charge : charge.id, ...chargeFacts(charge) };
		return null;
	};
}

/** The printed payment method (чл. 52о, ал. 1, т. 5), Bulgarian first. */
export function paymentMethodLabel(p: Pick<PaymentFacts, "methodType" | "cardBrand" | "cardLast4">): string {
	if (p.methodType === "card") {
		const brand = p.cardBrand ? p.cardBrand.toUpperCase() : null;
		const card = [brand, p.cardLast4 ? `•••• ${p.cardLast4}` : null].filter(Boolean).join(" ");
		return `Банкова карта / Card${card ? ` (${card})` : ""}, Stripe`;
	}
	return `${p.methodType}, Stripe`;
}

/** What the e-shop block needs beyond the payment facts. */
export interface EshopInputs {
	eshopNumber: string;
	orderNumber: string;
	payment: PaymentFacts;
	paidAt: Date;
	/** The sale's total in euro cents (the EUR equivalent for a non-EUR invoice). */
	totalEurMinor: number;
}

/** The чл. 52о block of a фактура, with its QR payload. Pure. */
export function buildEshopDocument(input: EshopInputs): FacturaEshopDocument {
	const paidOn = sofiaDateTime(input.paidAt);
	const totalEur = minorToDecimal(input.totalEurMinor, "EUR");
	return {
		eshopNumber: input.eshopNumber,
		orderNumber: input.orderNumber,
		transactionReference: input.payment.transactionReference,
		paymentMethod: { type: input.payment.methodType, label: paymentMethodLabel(input.payment) },
		paidOn,
		totalEur,
		qrPayload: qrPayload({
			eshopNumber: input.eshopNumber,
			orderNumber: input.orderNumber,
			transactionReference: input.payment.transactionReference,
			date: paidOn.date,
			time: paidOn.time,
			totalEur,
		}),
	};
}
