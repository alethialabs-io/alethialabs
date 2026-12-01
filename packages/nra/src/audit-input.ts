// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The JSON input of the monthly Наредба Н-18 Приложение № 38 audit file (audit-M.json): the
// e-shop, the month, every document under чл. 52о issued for an order in the month, every other
// number of the same series used in the month, and every refund paid in the month. Nothing here
// reads a database or a secret; whoever runs `nra:audit` hands the file over.
//
// Three values are OPEN QUESTIONS for the accountant (AUDIT_OPEN_QUESTIONS). They are config the
// operator must state, never defaults the code picks, except the tax group of a line on which no VAT
// is charged, which defaults to "А" as the research suggests and stays overridable.
//
// Amounts are decimal strings in euro, parsed exactly to cents; never floats. Objects are strict: an
// unknown key is refused, not ignored.

import { z } from "zod";
import { SALE_TREATMENTS } from "./input";

/** A non-negative decimal amount in euro with at most two places: "12", "12.5", "12.34". */
const eur = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'a non-negative euro amount with at most two decimals, e.g. "12.34"');

/** A quantity with at most two places, as the XSD's art_quant allows: "1", "2.5". */
const quantity = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'a quantity with at most two decimals, e.g. "1"');

/** YYYY-MM-DD. */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");

/** A number of the чл. 52о series: ten Arabic digits (чл. 52о, ал. 1, т. 1). */
const documentNumber = z.string().regex(/^\d{10}$/, "the ten-digit document number");

/** The Н-18 tax groups (чл. 27, ал. 1), in Cyrillic. */
export const TAX_GROUPS = ["А", "Б", "В", "Г"] as const;

/** A Н-18 tax group. */
export type TaxGroup = (typeof TAX_GROUPS)[number];

/** The VAT rate, in percent, each tax group stands for; the audit file carries the rate (art_vat_rate), not the group. */
export const TAX_GROUP_RATE: Readonly<Record<TaxGroup, number>> = { А: 0, Б: 20, В: 20, Г: 9 };

/**
 * A PAYM code of the XSD (`paym`): 1 exempt under чл. 3 without a postal money transfer, 2 virtual
 * POS terminal, 3 cash on delivery with a postal money transfer, 4 payment-service provider, 5 other,
 * 6 reflected with a fiscal receipt (in the enumeration, not in the annotation). This builder writes
 * 1 (a bank transfer) and the configured Stripe code (2 or 4).
 */
export type PaymCode = 1 | 2 | 4;

/** How the buyer paid one order. */
export const AUDIT_PAYMENT_METHODS = [
	/** Through Stripe: written with `stripe.paym` (an open question) and `stripe.procId`. */
	"stripe",
	/** A bank transfer the shop software recorded: PAYM 1. */
	"bank_transfer",
] as const;

/** How the shop returned money (`r_paym`): 1 to a payment account, 2 to a card, 3 cash, 4 other. */
export const REFUND_METHODS = { bank_account: 1, card: 2, cash: 3, other: 4 } as const;

/** One item of an order (one `artenum`). */
const lineSchema = z.strictObject({
	/** What was sold, as on the document ("Alethia Pro, monthly"). Cut to the XSD's 200 characters. */
	name: z.string().min(1),
	quantity,
	/** The unit price before VAT (and before any discount), in euro. */
	unitPriceEur: eur,
	/** quantity × unitPriceEur, before VAT; checked to the cent. */
	netEur: eur,
	/** The VAT on the line; checked against the tax group's rate to the cent. */
	vatEur: eur,
	/** The Н-18 tax group printed on the document. Derived from the document's treatment when absent; refused when it disagrees. */
	taxGroup: z.enum(TAX_GROUPS).optional(),
});

/** One document under чл. 52о (or a фактура carrying its data, чл. 52о, ал. 2–3), for one order. */
const documentSchema = z.strictObject({
	/** The ten-digit number of the document. */
	number: documentNumber,
	/** The document's date; must lie in the month. */
	issueDate: isoDate,
	/** The order's unique number in the shop software (`ord_n`, max 300 characters). */
	orderNumber: z.string().min(1).max(300),
	/** The order's date (`ord_d`); not after the document's date. */
	orderDate: isoDate,
	/** The financial transaction's reference (`trans_n`): for Stripe, the PaymentIntent or Charge ID. */
	transactionRef: z.string().min(1).max(200),
	paymentMethod: z.enum(AUDIT_PAYMENT_METHODS),
	/** The VAT treatment, as in facturi-M.json; decides the default tax group of every line. */
	treatment: z.enum(SALE_TREATMENTS),
	lines: z.array(lineSchema).min(1),
	/** What the buyer paid, VAT included; must equal the sum of the lines (`ord_total2`). */
	totalEur: eur,
});

/** A number of the same series used in the month by something that is not a shop order. */
const otherNumberSchema = z.strictObject({
	number: documentNumber,
	/** What took it: "credit note to 0000000101", "manual фактура", "cancelled". */
	reason: z.string().min(1),
});

/** One refund paid to a buyer in the month (one `rorderenum`). */
const refundSchema = z.strictObject({
	/** The refunded order's number in the shop software; the order may be of an earlier month. */
	orderNumber: z.string().min(1).max(300),
	/** The amount returned, VAT included; greater than zero. */
	amountEur: eur,
	/** The day the money was returned; must lie in the month. */
	date: isoDate,
	method: z.enum(["bank_account", "card", "cash", "other"]),
});

/** audit-M.json, version 1. */
export const auditInputSchema = z.strictObject({
	version: z.literal(1),
	/** YYYY-MM: the month the file reports. */
	month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month as YYYY-MM"),
	/** The file's creation date (`creation_date`); after the month has ended. */
	creationDate: isoDate,
	shop: z.strictObject({
		/** The company's ЕИК (`eik`): 9 or 13 digits. */
		eik: z.string().regex(/^\d{9}(\d{4})?$/, "the 9- or 13-digit ЕИК"),
		/** The company's VAT number; when given it must be "BG" + the ЕИК. */
		vatNumber: z.string().regex(/^BG\d{9,10}$/, "BG followed by the 9- or 10-digit number").optional(),
		/** The unique number the NRA assigned to the e-shop at registration (`e_shop_n`, max 10). */
		eShopNumber: z.string().min(1).max(10),
		/** The shop's domain (`domain_name`, max 200): "alethialabs.io". */
		domain: z.string().min(1).max(200),
		/** `e_shop_type`: 1 own domain, 2 an online marketplace. */
		type: z.union([z.literal(1), z.literal(2)]).default(1),
	}),
	/**
	 * How Stripe payments are coded. OPEN QUESTION (AUDIT_OPEN_QUESTIONS): the accountant picks once
	 * and the value is kept. Required: there is no default.
	 */
	stripe: z.strictObject({
		/** OPEN QUESTION: 4 (доставчик на платежни услуги) or 2 (виртуален ПОС). The research leans to 4. */
		paym: z.union([z.literal(2), z.literal(4)]),
		/** OPEN QUESTION: the PSP's identifier (`proc_id`, max 200): its foreign registration or VAT number and name. Required with PAYM 4. */
		procId: z.string().min(1).max(200).nullable(),
		/** The virtual POS terminal's number (`pos_n`, max 200), written with PAYM 2 when known. */
		posNumber: z.string().min(1).max(200).nullable().default(null),
	}),
	/** Tax groups. OPEN QUESTION: the group of a line on which no VAT is charged (reverse charge, place of supply outside Bulgaria). */
	taxGroups: z
		.strictObject({
			/** Default "А" (Н-18 чл. 27, ал. 1: "продажби, за които не се начислява ДДС"), per the research. */
			noVatCharged: z.enum(TAX_GROUPS).default("А"),
		})
		.default({ noVatCharged: "А" }),
	/** The last number of the series issued before this month; when given, the month must start at the next one. */
	previousNumber: documentNumber.nullable().default(null),
	documents: z.array(documentSchema),
	/** Numbers of the series used in the month by credit notes and other non-order documents, so the series can be checked for gaps. */
	otherNumbers: z.array(otherNumberSchema).default([]),
	refunds: z.array(refundSchema).default([]),
});

/** The parsed audit-M.json. */
export type AuditInput = z.infer<typeof auditInputSchema>;
/** audit-M.json as written, before defaults. */
export type AuditInputFile = z.input<typeof auditInputSchema>;
/** One document of the month. */
export type AuditDocument = z.infer<typeof documentSchema>;
/** One line of a document. */
export type AuditLine = z.infer<typeof lineSchema>;
/** One refund of the month. */
export type AuditRefund = z.infer<typeof refundSchema>;

/** The PAYM code of a payment method under `stripe`. */
export function paymOf(method: (typeof AUDIT_PAYMENT_METHODS)[number], stripe: AuditInput["stripe"]): PaymCode {
	return method === "stripe" ? stripe.paym : 1;
}

/** The questions the accountant must answer before the first real file; each is a config value above. */
export const AUDIT_OPEN_QUESTIONS: readonly string[] = [
	"stripe.paym: is a Stripe card payment PAYM 4 (доставчик на платежни услуги) or PAYM 2 (виртуален ПОС)? The research leans to 4.",
	"stripe.procId: which identifier of Stripe goes in PROC_ID (Stripe Payments Europe, Limited's Irish registration or VAT number, with its name)?",
	'taxGroups.noVatCharged: is a reverse-charge or outside-scope line tax group "А"? The research says yes; it is the default.',
	"A month with no orders: the XSD requires at least one order, so no file can be built. Is no file due (the research's reading), or must the NRA be asked?",
	"Discounts: lines are reported at the price actually charged and ord_disc is always 0.00; confirm, or say how a coupon must be reported.",
	"Encoding: the file declares windows-1251, as the public plugins write it; confirm with a real upload that the portal accepts it (UTF-8 is the alternative).",
];

/** The result of parsing audit-M.json: the value, or every problem with its path. */
export type ParsedAudit = { ok: true; value: AuditInput } | { ok: false; problems: string[] };

/** Validates an already-built audit input object. */
export function checkAuditInput(raw: unknown): ParsedAudit {
	const parsed = auditInputSchema.safeParse(raw);
	if (parsed.success) return { ok: true, value: parsed.data };
	return { ok: false, problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`) };
}

/** Parses audit-M.json. */
export function parseAuditInput(json: string): ParsedAudit {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch (err) {
		return { ok: false, problems: [`not JSON: ${err instanceof Error ? err.message : String(err)}`] };
	}
	return checkAuditInput(raw);
}
