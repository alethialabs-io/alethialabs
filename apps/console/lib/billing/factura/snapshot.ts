// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Builds the Art. 114 snapshot of a фактура (FacturaSnapshot, types/jsonb.types.ts) from Stripe's
// paid invoice (#7368). Pure: the number, the dates and the EUR rate are passed in, so the same
// inputs always give the same snapshot, and the PDF rendered from it is reproducible.
//
// What each field is, and where it comes from:
//  - supplier: the company (`LEGAL_ENTITY`), with its ЕИК as the Art. 84 ДОПК number while it is not
//    VAT-registered (TAX_MARKET_PRECONDITIONS.md §2.4);
//  - recipient: the Stripe invoice's customer name, address and tax ids, as `checks.ts` required;
//  - lines: the Stripe invoice lines. When they do not add up to the taxable amount (a discount, a
//    credit), one line carries the difference, so the document always adds up;
//  - amounts: the taxable amount is Stripe's total before tax; VAT is 0 (Art. 113(9));
//  - eurEquivalent: only for a non-EUR invoice, at the ECB reference rate for the chargeable date
//    (Art. 114(5); the 2026-11-23 ruling), recorded with the rate and its date.
//
// A REGISTERED supplier's document (`SnapshotInputs.registered`, from 2026-12-01: vat-treatment.ts `registeredOn`)
// differs in exactly these fields: the supplier block prints the VAT number; every line carries its
// Н-18 tax group, rate and VAT, the lines' VAT adding up to the tax Stripe charged; VAT is that tax
// and the total Stripe's total; the ground is the treatment's (null when VAT is charged); and, for a
// card payment, the чл. 52о block (below). Without `registered` the snapshot is byte-for-byte what
// it was, so every earlier фактура still re-renders to its recorded SHA-256.

import { LEGAL_ENTITY } from "@repo/legal/entity";
import type Stripe from "stripe";
import { type EurRate, toEurMinor } from "@/lib/billing/ecb-rate";
import { NRA_ESHOP_NUMBER_ENV, nraEshopNumber } from "@/lib/billing/provider/direct-card";
import type { FacturaEshopDocument, FacturaLine, FacturaParty, FacturaSnapshot } from "@/types/jsonb.types";
import type { FacturaSource, FacturaSourceLine } from "./checks";
import { minorToDecimal } from "./export";
import { taxGroupOf, type VatTreatment, vatAmountMinor } from "./vat-treatment";

/** The document name of a фактура (Art. 114(1), point 1). */
export const FACTURA_DOCUMENT_NAME = "ФАКТУРА";

/** What the snapshot needs beyond the Stripe invoice. */
export interface SnapshotInputs {
	/** The ten-digit number taken from the series. */
	number: string;
	/** YYYY-MM-DD. */
	issueDate: string;
	/** YYYY-MM-DD: the date of the chargeable event (the payment). */
	chargeableDate: string;
	/** The ground for charging no VAT. */
	noVatGround: string;
	/** The rate for a non-EUR invoice; ignored for EUR. */
	eurRate: EurRate | null;
	/** Present when the supplier was VAT-registered on the chargeable date (see the header). */
	registered?: RegisteredInputs;
}

/** What a registered supplier's фактура adds. */
export interface RegisteredInputs {
	/** The decided treatment (vat-treatment.ts). */
	vat: VatTreatment;
	/** The supplier's VAT number, printed after its ЕИК (Art. 114(1), point 4). */
	supplierVatNumber: string;
	/** The tax Stripe charged, in minor units: the document's VAT. */
	vatMinor: number;
	/** The чл. 52о block, for a card payment; null for an invoice nothing was paid on by card. */
	eshop: FacturaEshopDocument | null;
}

/**
 * The supplier block: the company as registered. The registered address reads "town, district,
 * street…, country"; it is printed street first, then town and district. The country is printed
 * from `country`, as for the recipient. `vatNumber` is the supplier's VAT number once it is
 * registered (Art. 114(1), point 4), printed after the ЕИК; the Stripe path passes none.
 */
export function supplierParty(vatNumber: string | null = null): FacturaParty {
	const parts = LEGAL_ENTITY.registeredAddressBulgarian.split(", ");
	return {
		name: `${LEGAL_ENTITY.legalNameBulgarian} ЕДПК`,
		addressLines: [parts.slice(2, -1).join(", "), parts.slice(0, 2).join(", ")],
		country: "BG",
		identifiers: [
			{ label: "ЕИК / Company ID", value: LEGAL_ENTITY.registrationNumber },
			...(vatNumber ? [{ label: "ДДС № / VAT No.", value: vatNumber }] : []),
		],
	};
}

/** The recipient block from the Stripe invoice's customer details. */
function recipientParty(inv: FacturaSource): FacturaParty {
	const a = inv.customer_address;
	const town = [a?.postal_code, a?.city].filter(Boolean).join(" ");
	const addressLines = [a?.line1, a?.line2, town, a?.state].filter(
		(v): v is string => typeof v === "string" && v.trim() !== "",
	);
	return {
		name: inv.customer_name?.trim() ?? "",
		addressLines,
		country: (a?.country ?? "").toUpperCase(),
		identifiers: (inv.customer_tax_ids ?? [])
			.filter((t) => Boolean(t.value?.trim()))
			.map((t) => ({ label: t.type === "eu_vat" ? "ДДС № / VAT No." : "Идент. № / ID No.", value: t.value ?? "" })),
	};
}

/** epoch seconds → YYYY-MM-DD (UTC), or null. */
function isoDay(epochSeconds: number | null | undefined): string | null {
	return epochSeconds ? new Date(epochSeconds * 1000).toISOString().slice(0, 10) : null;
}

/** One фактура line from one Stripe line. */
function line(src: FacturaSourceLine): FacturaLine {
	const quantity = src.quantity && src.quantity > 0 ? src.quantity : 1;
	return {
		description: src.description?.trim() || "Услуга / Service",
		quantity,
		unitAmountMinor: Math.round(src.amount / quantity),
		amountMinor: src.amount,
		periodStart: isoDay(src.period?.start),
		periodEnd: isoDay(src.period?.end),
	};
}

/** A Stripe line's net amount: `amount` without the tax an inclusive price carries inside it. */
function netAmount(src: FacturaSourceLine): number {
	const inclusive = (src.taxes ?? []).filter((t) => t.tax_behavior === "inclusive").reduce((sum, t) => sum + t.amount, 0);
	return src.amount - inclusive;
}

/**
 * The lines with their tax group, rate and VAT. Each line's VAT is its net at the rate, rounded; the
 * rounding difference to `vatMinor` (what Stripe charged, rounded per line and after discounts) goes
 * on the line with the largest amount, so the printed lines add up to the printed total.
 */
function withVat(lines: FacturaLine[], ratePercent: number, vatMinor: number): FacturaLine[] {
	const group = taxGroupOf(ratePercent);
	const out = lines.map((l) => ({ ...l, taxGroup: group, vatRatePercent: ratePercent, vatMinor: vatAmountMinor(l.amountMinor, ratePercent) }));
	const diff = vatMinor - out.reduce((sum, l) => sum + l.vatMinor, 0);
	if (diff !== 0 && out.length) {
		const largest = out.reduce((best, l, i) => (Math.abs(l.amountMinor) > Math.abs(out[best].amountMinor) ? i : best), 0);
		out[largest] = { ...out[largest], vatMinor: out[largest].vatMinor + diff };
	}
	return out;
}

/** The publication date in a rate source such as `ECB:2027-01-14`; the chargeable date otherwise. */
export function rateDate(rate: EurRate, fallback: string): string {
	return /^[A-Z]+:(\d{4}-\d{2}-\d{2})$/.exec(rate.source)?.[1] ?? fallback;
}

/**
 * The snapshot of the фактура for a paid Stripe invoice. The caller has run the checks in
 * `checks.ts`, and passes a rate whenever the currency is not EUR.
 */
export function buildFacturaSnapshot(inv: FacturaSource, input: SnapshotInputs): FacturaSnapshot {
	if (input.registered) return buildRegisteredSnapshot(inv, input, input.registered);
	const currency = inv.currency.toUpperCase();
	const taxBaseMinor = inv.total_excluding_tax ?? inv.total;
	const lines = (inv.lines?.data ?? []).map(line);
	const linesTotal = lines.reduce((sum, l) => sum + l.amountMinor, 0);
	if (linesTotal !== taxBaseMinor) {
		const diff = taxBaseMinor - linesTotal;
		lines.push({
			description: "Отстъпка или кредит / Discount or credit",
			quantity: 1,
			unitAmountMinor: diff,
			amountMinor: diff,
			periodStart: null,
			periodEnd: null,
		});
	}
	const eurRate = currency === "EUR" ? null : input.eurRate;
	return {
		version: 1,
		documentName: FACTURA_DOCUMENT_NAME,
		number: input.number,
		issueDate: input.issueDate,
		chargeableDate: input.chargeableDate,
		supplier: supplierParty(),
		recipient: recipientParty(inv),
		lines,
		currency,
		taxBaseMinor,
		vatMinor: 0,
		totalMinor: taxBaseMinor,
		noVatGround: input.noVatGround,
		eurEquivalent: eurRate
			? {
					taxBaseEurMinor: toEurMinor(taxBaseMinor, currency, eurRate),
					vatEurMinor: 0,
					rate: eurRate.eurPerUnit,
					rateDate: rateDate(eurRate, input.chargeableDate),
					source: eurRate.source,
				}
			: null,
		original: null,
		stripeInvoiceNumber: inv.number ?? null,
	};
}

/** The lines of `inv` at their net amounts, with a difference line when they do not add up to `taxBaseMinor`. */
function netLines(inv: FacturaSource, taxBaseMinor: number): FacturaLine[] {
	const lines = (inv.lines?.data ?? []).map((src) => {
		const l = line(src);
		const net = netAmount(src);
		return net === l.amountMinor ? l : { ...l, amountMinor: net, unitAmountMinor: Math.round(net / l.quantity) };
	});
	const diff = taxBaseMinor - lines.reduce((sum, l) => sum + l.amountMinor, 0);
	if (diff !== 0) {
		lines.push({
			description: "Отстъпка или кредит / Discount or credit",
			quantity: 1,
			unitAmountMinor: diff,
			amountMinor: diff,
			periodStart: null,
			periodEnd: null,
		});
	}
	return lines;
}

/** The snapshot of a registered supplier's фактура (see the header). */
function buildRegisteredSnapshot(inv: FacturaSource, input: SnapshotInputs, reg: RegisteredInputs): FacturaSnapshot {
	const currency = inv.currency.toUpperCase();
	const taxBaseMinor = inv.total_excluding_tax ?? inv.total - reg.vatMinor;
	const lines = withVat(netLines(inv, taxBaseMinor), reg.vat.ratePercent, reg.vatMinor);
	const eurRate = currency === "EUR" ? null : input.eurRate;
	return {
		version: 1,
		documentName: FACTURA_DOCUMENT_NAME,
		number: input.number,
		issueDate: input.issueDate,
		chargeableDate: input.chargeableDate,
		supplier: supplierParty(reg.supplierVatNumber),
		recipient: recipientParty(inv),
		lines,
		currency,
		taxBaseMinor,
		vatMinor: reg.vatMinor,
		totalMinor: taxBaseMinor + reg.vatMinor,
		noVatGround: reg.vat.ground,
		eurEquivalent: eurRate
			? {
					taxBaseEurMinor: toEurMinor(taxBaseMinor, currency, eurRate),
					vatEurMinor: toEurMinor(reg.vatMinor, currency, eurRate),
					rate: eurRate.eurPerUnit,
					rateDate: rateDate(eurRate, input.chargeableDate),
					source: eurRate.source,
				}
			: null,
		original: null,
		stripeInvoiceNumber: inv.number ?? null,
		source: "stripe",
		vatTreatment: reg.vat.treatment,
		vatRatePercent: reg.vat.ratePercent || null,
		eshop: reg.eshop,
	};
}

// ── The Наредба Н-18 чл. 52о e-shop block ─────────────────────────────────────────────────────
//
// The e-shop data a Stripe фактура carries (чл. 3, ал. 17; чл. 52о). A shop that takes
// card payments without a fiscal device must give the customer, at the time of every card payment, a
// document with the чл. 52о, ал. 1 data; a фактура that carries the т. 3-6 data replaces it
// (чл. 52о, ал. 3). So every Stripe фактура of a registered supplier for a card payment carries:
//   т. 3  the unique customer order number           → `orderNumberOf` (the Stripe invoice id)
//   т. 4  the reference of the financial transaction  → the Stripe PaymentIntent id
//   т. 5  per line the tax group, and the payment method (the lines' tax groups are in snapshot.ts)
//   т. 6  a QR code under Прил. 18а                   → `qrPayload`, `QR_FIELD_ORDER`
// plus the e-shop's NRA number, which the QR code starts with. The research behind every choice
// here is management spec/features/beta-2027-01-31/research/stripe-direct-n18-2026-12.md §1.3.
// Pure, like the rest of this file (it runs under plain tsx, lib/billing/nra/demo.ts): the Stripe
// client is passed in (issue.ts wires the console's).

/** The environment variable holding the e-shop's NRA number, received by email after the Прил. 33 registration. */
export const ESHOP_NUMBER_ENV = NRA_ESHOP_NUMBER_ENV;

/**
 * The e-shop's NRA number, or null when none (or a malformed one) is configured. Read through the
 * direct card checkout's accessor (provider/direct-card.ts `nraEshopNumber`), the single reading of
 * NRA_ESHOP_NUMBER: the number that let the sale run is the number this document prints.
 */
export function eshopNumber(env: { readonly [name: string]: string | undefined } = process.env): string | null {
	return nraEshopNumber(env);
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
 * SEVEN positions, the second one EMPTY. The ordinance text for software under чл. 52т reads
 * "<уникален номер на електронния магазин>*< >*<уникален номер на клиентската поръчка>*<референтен
 * номер на финансовата трансакция>*<дата … ГГГГ-ММ-ДД>*<час … ЧЧ:ММ:СС>*<обща сума на продажбата>";
 * the raw lex.bg text has a literal "< >" in the second slot, mirroring the fiscal-device layout whose
 * second field is the document number. A reader built from the annex parses by position, so a six-field
 * code would shift every later field by one; bgERP's `eshopn18` emits the seven-field form too.
 * `qrPayload` renders an `"empty"` field as the empty string, so the code reads
 * `RF…**in_…*pi_…*YYYY-MM-DD*HH:MM:SS*66.00`. Date and time are the payment moment in Europe/Sofia
 * (`sofiaDateTime`), the total EUR with a dot and two decimals (`minorToDecimal`). Research:
 * management spec/features/beta-2027-01-31/research/stripe-direct-open-questions-2026-12.md §2.
 */
export const QR_FIELD_ORDER = [
	"eshopNumber",
	"empty",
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
	/** The order's discount, net of VAT, in euro cents (`discountMinor`); 0 or absent when none. */
	discountEurMinor?: number;
}

/**
 * The discount Stripe applied to an invoice, in its currency's minor units: the sum of its
 * `total_discount_amounts`. Every catalog price is tax-EXCLUSIVE (lib/billing/stripe-tax-behavior.ts),
 * so this is net of VAT, which is what Прил. 38 reports as `ord_disc` next to the lines' list prices.
 */
export function discountMinor(inv: Pick<FacturaSource, "total_discount_amounts">): number {
	return (inv.total_discount_amounts ?? []).reduce((sum, d) => sum + d.amount, 0);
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
		...(input.discountEurMinor && input.discountEurMinor > 0
			? { discountEur: minorToDecimal(input.discountEurMinor, "EUR") }
			: {}),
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
