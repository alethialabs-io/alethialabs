// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The JSON input of the monthly Наредба Н-18 Приложение № 38 audit file (audit-M.json): the
// e-shop, the month, every document under чл. 52о issued for an order in the month, every other
// number of the same series used in the month, and every refund paid in the month. Nothing here
// reads a database or a secret; whoever runs `nra:audit` hands the file over.
//
// The configuration defaults are the rulings of the primary-source research (management
// spec/features/beta-2027-01-31/research/stripe-direct-open-questions-2026-12.md, §1, §3, §6, §7):
// a Stripe card payment is PAYM 4 (доставчик на платежни услуги) with PROC_ID naming the acquiring
// payment institution (`STRIPE_PROC_ID`), `trans_n` the PaymentIntent id, no `pos_n`; a line with no
// VAT is tax group "А"; the file is windows-1251 (audit.ts); every amount is in euro. Each stays
// overridable in audit-M.json. What is still open is listed in AUDIT_OPEN_QUESTIONS.
//
// Discounts (research §8): a line is reported at its LIST price ("Единична цена (без отстъпка)"), with
// its pre-discount VAT, and the order's discount in `discountEur` (ord_disc); ord_vat is the VAT
// actually charged on the discounted base and ord_total2 = ord_total1 − ord_disc + ord_vat.
//
// Amounts are decimal strings in euro, parsed exactly to cents; never floats. Objects are strict: an
// unknown key is refused, not ignored.

import { z } from "zod";
import { SALE_TREATMENTS } from "./input";
import { percentOf } from "./month";
import { centsToDecimal } from "./record";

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
 * 1 (a bank transfer) and the configured Stripe code (4 by default; 2 stays selectable).
 */
export type PaymCode = 1 | 2 | 4;

/**
 * The PAYM code of a Stripe card payment: 4, "доставчик на платежни услуги". Code 2 (виртуален ПОС) is
 * built around a POS terminal NUMBER, which Stripe does not issue; card money settles first to the PSP
 * (Н-18 чл. 52п, ал. 2), the case code 4 plus PROC_ID names. Research §1.
 */
export const STRIPE_PAYM = 4;

/**
 * PROC_ID of a Stripe card payment: the payment-service provider that acquires the card payment and
 * holds the funds. Прил. 38 asks for "ЕИК, а за чуждестранни лица - ДДС номер, номер от търговски
 * регистър, идентификационен номер за данъчни цели или друг, както и наименование на доставчика".
 *
 * Stripe Technology Europe, Limited (STEL) is the e-money institution authorised by the Central Bank
 * of Ireland under reference C187865 to "acquire payment transactions" (stripe.com/legal/stel); Stripe
 * Payments Europe, Limited (SPEL, CRO 513174) is the commercial counterparty of the services agreement.
 * The CBI reference is the only STEL identifier Stripe itself publishes, so it is the "или друг"
 * identifier here. UNCONFIRMED: STEL's Irish company (CRO) number; a third party gives 599050, which
 * nobody has checked against the CRO register. If it is confirmed, it may be added; the CBI reference
 * stays valid either way. The Прил. 33 registration names both SPEL and STEL (research §1, §14).
 */
export const STRIPE_PROC_ID = "Stripe Technology Europe, Limited, IE, Central Bank of Ireland ref. C187865";

/** How the buyer paid one order. */
export const AUDIT_PAYMENT_METHODS = [
	/** Through Stripe: written with `stripe.paym` and `stripe.procId` (defaults `STRIPE_PAYM`, `STRIPE_PROC_ID`). */
	"stripe",
	/** A bank transfer the shop software recorded: PAYM 1. */
	"bank_transfer",
] as const;

/** How the shop returned money (`r_paym`): 1 to a payment account, 2 to a card, 3 cash, 4 other. */
export const REFUND_METHODS = { bank_account: 1, card: 2, cash: 3, other: 4 } as const;

/** One item of an order (one `artenum`). */
export const auditLineSchema = z.strictObject({
	/** What was sold, as on the document ("Alethia Pro, monthly"). Cut to the XSD's 200 characters. */
	name: z.string().min(1),
	quantity,
	/** The LIST unit price before VAT and before any discount ("без отстъпка"), in euro; the discount is the document's `discountEur`. */
	unitPriceEur: eur,
	/** quantity × unitPriceEur, before VAT and discount; checked to the cent. */
	netEur: eur,
	/** The VAT on the line's list net (before the discount); checked against the tax group's rate to the cent. */
	vatEur: eur,
	/** The Н-18 tax group printed on the document. Derived from the document's treatment when absent; refused when it disagrees. */
	taxGroup: z.enum(TAX_GROUPS).optional(),
});

/** One document under чл. 52о (or a фактура carrying its data, чл. 52о, ал. 2–3), for one order. */
export const auditDocumentSchema = z.strictObject({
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
	lines: z.array(auditLineSchema).min(1),
	/**
	 * The order's discount, net of VAT (`ord_disc`): for a Stripe invoice, the sum of its
	 * `total_discount_amounts` (the console records it on the фактура's чл. 52о block as `discountEur`).
	 * "0" when there was none.
	 */
	discountEur: eur.default("0"),
	/**
	 * The VAT actually charged on the order (`ord_vat`), on the discounted base. Optional: without a
	 * discount it is the sum of the lines' VAT; with one it defaults to the group's rate on the
	 * discounted net, and when given (Stripe rounds per line) must be within a cent per line of that.
	 */
	vatEur: eur.optional(),
	/** What the buyer paid, VAT included (`ord_total2`): the lines' list net − discountEur + the VAT charged. */
	totalEur: eur,
});

/** A number of the same series used in the month by something that is not a shop order. */
export const auditOtherNumberSchema = z.strictObject({
	number: documentNumber,
	/** What took it: "credit note to 0000000101", "manual фактура", "cancelled". */
	reason: z.string().min(1),
});

/** One refund paid to a buyer in the month (one `rorderenum`). */
export const auditRefundSchema = z.strictObject({
	/** The refunded order's number in the shop software; the order may be of an earlier month. */
	orderNumber: z.string().min(1).max(300),
	/** The amount returned, VAT included; greater than zero. */
	amountEur: eur,
	/** The day the money was returned; must lie in the month. */
	date: isoDate,
	method: z.enum(["bank_account", "card", "cash", "other"]),
});

/** The e-shop as the NRA registered it (Прил. 33): the `<e_shop>` header of the file. */
export const auditShopSchema = z.strictObject({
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
});

/** audit-M.json, version 1. */
export const auditInputSchema = z.strictObject({
	version: z.literal(1),
	/** YYYY-MM: the month the file reports. */
	month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month as YYYY-MM"),
	/** The file's creation date (`creation_date`); after the month has ended. */
	creationDate: isoDate,
	shop: auditShopSchema,
	/**
	 * How Stripe payments are coded. Defaults to the research's ruling (§1): PAYM 4 with
	 * `STRIPE_PROC_ID` and no POS number; `trans_n` is each document's `transactionRef` (`pi_…`).
	 */
	stripe: z
		.strictObject({
			/** 4 (доставчик на платежни услуги), the default, or 2 (виртуален ПОС). */
			paym: z.union([z.literal(2), z.literal(4)]).default(STRIPE_PAYM),
			/** The PSP's identifier and name (`proc_id`, max 200). Required with PAYM 4. */
			procId: z.string().min(1).max(200).nullable().default(STRIPE_PROC_ID),
			/** The virtual POS terminal's number (`pos_n`, max 200), written only with PAYM 2. Stripe issues none. */
			posNumber: z.string().min(1).max(200).nullable().default(null),
		})
		.default({ paym: STRIPE_PAYM, procId: STRIPE_PROC_ID, posNumber: null }),
	/** Tax groups: the group of a line on which no VAT is charged (reverse charge, place of supply outside Bulgaria). */
	taxGroups: z
		.strictObject({
			/** Default "А" (Н-18 чл. 27, ал. 1: "продажби, за които не се начислява ДДС"), research §3. */
			noVatCharged: z.enum(TAX_GROUPS).default("А"),
		})
		.default({ noVatCharged: "А" }),
	/** The last number of the series issued before this month; when given, the month must start at the next one. */
	previousNumber: documentNumber.nullable().default(null),
	documents: z.array(auditDocumentSchema),
	/** Numbers of the series used in the month by credit notes and other non-order documents, so the series can be checked for gaps. */
	otherNumbers: z.array(auditOtherNumberSchema).default([]),
	refunds: z.array(auditRefundSchema).default([]),
});

/** The parsed audit-M.json. */
export type AuditInput = z.infer<typeof auditInputSchema>;
/** audit-M.json as written, before defaults. */
export type AuditInputFile = z.input<typeof auditInputSchema>;
/** One document of the month. */
export type AuditDocument = z.infer<typeof auditDocumentSchema>;
/** One line of a document. */
export type AuditLine = z.infer<typeof auditLineSchema>;
/** One refund of the month. */
export type AuditRefund = z.infer<typeof auditRefundSchema>;

/** The PAYM code of a payment method under `stripe`. */
export function paymOf(method: (typeof AUDIT_PAYMENT_METHODS)[number], stripe: AuditInput["stripe"]): PaymCode {
	return method === "stripe" ? stripe.paym : 1;
}

/**
 * What is still unconfirmed before the first real file. The configuration questions (PAYM, PROC_ID,
 * the no-VAT tax group, the encoding, discounts) are ruled by the research and are the defaults above;
 * what remains has no primary source. Resolved: a month with no orders files nothing (NRA infocenter
 * reply, 2026-12-02), which is what `buildAuditFile` returns as `no_file`.
 */
export const AUDIT_OPEN_QUESTIONS: readonly string[] = [
	"stripe.procId: STEL's Irish company (CRO) number is unconfirmed; the default names STEL by its Central Bank of Ireland reference C187865, which Stripe publishes.",
	"Encoding: windows-1251 is what the NRA's own XSD and sample declare; whether the portal also accepts UTF-8 is unverified (and not needed).",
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

// ── The two halves of the file, and how they join ──────────────────────────────────────────────
//
// The two halves of the monthly Наредба Н-18 Приложение № 38 audit file, and how they join.
//
//  - audit-orders-M.json (AuditOrdersFile): what the console's month export (`factura:export`) knows
//    from its `factura` table. The e-shop (ЕИК, VAT number, the NRA's e-shop number RF…, the domain),
//    the last number of the series before the month, one `documents[]` entry per чл. 52о document
//    issued in the month (order number, order date, transaction reference, payment method, the lines
//    at list price with their VAT, the discount, the VAT charged, the total), and every other number
//    of the series the month used (credit notes, manual фактури) so the series is checked for gaps.
//    Written by apps/console/lib/billing/nra/sales-documents.ts (`auditOrdersFromFacturi`).
//  - audit-feed.json (the books repo, months/M/stripe/audit-feed.json): what Stripe says happened to
//    the money. Its `refunds[]` are already in the shape of audit-input `refunds[]` (`rorderenum`):
//    money actually returned in the month, dated the day it was returned. Its `payments[]` are each
//    Stripe payment of the month with its order number and PaymentIntent; its `problems[]` are what
//    the books could not map (an unknown order, a non-EUR amount, a refund not yet succeeded).
//
// `assembleAuditInput` joins them into audit-M.json (AuditInput) and refuses, listing every reason,
// when the two halves disagree on the month, when the feed reports a problem (a refund that cannot
// be reported is a file that cannot be right), or when the result is not a valid AuditInput. It also
// compares the payments with the documents; a mismatch is a WARNING, not a refusal, because a payment
// made just before midnight on the last day can legitimately get its document on the 1st of the
// next month — a person reads the warning and decides.
//
// Nothing here reads a database, the network or a secret.


/** YYYY-MM. */
const auditMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month as YYYY-MM");

/** audit-orders-M.json, version 1: the console's half of the month's audit file. */
export const auditOrdersFileSchema = z.strictObject({
	version: z.literal(1),
	month: auditMonth,
	shop: auditShopSchema,
	/** The last number of the series issued before the month (any kind of document); null when none was. */
	previousNumber: z
		.string()
		.regex(/^\d{10}$/, "the ten-digit document number")
		.nullable(),
	documents: z.array(auditDocumentSchema),
	otherNumbers: z.array(auditOtherNumberSchema),
});

/** audit-orders-M.json as written. */
export type AuditOrdersFile = z.input<typeof auditOrdersFileSchema>;

/** One payment of the books' feed: only what the join reads. Other keys are kept by the books and ignored here. */
const feedPaymentSchema = z.object({
	orderNumber: z.string().nullable(),
	transactionRef: z.string().nullable(),
	date: z.string(),
});

/** The books' months/M/stripe/audit-feed.json, version 1: only what the join reads. */
export const auditFeedSchema = z.object({
	version: z.literal(1),
	month: auditMonth,
	payments: z.array(feedPaymentSchema),
	refunds: z.array(auditRefundSchema),
	problems: z.array(z.string()),
});

/** The books' audit-feed.json as the join reads it. */
export type AuditFeed = z.infer<typeof auditFeedSchema>;

/** The result of a join: audit-M.json, or every reason it cannot be made. */
export type AssembledAudit =
	| { ok: true; input: AuditInputFile; value: Extract<ParsedAudit, { ok: true }>["value"]; warnings: string[] }
	| { ok: false; problems: string[] };

/** What `assembleAuditInput` is given. */
export interface AssembleOptions {
	/** The file's creation date (`creation_date`), YYYY-MM-DD: the day it is built. */
	creationDate: string;
}

/** The issues of a failed parse, each with its path, prefixed by `file`. */
function problemsOf(file: string, error: z.ZodError): string[] {
	return error.issues.map((i) => `${file}: ${i.path.join(".") || "(file)"}: ${i.message}`);
}

/** Parses audit-orders-M.json's text. */
export function parseAuditOrders(json: string): { ok: true; value: z.infer<typeof auditOrdersFileSchema> } | { ok: false; problems: string[] } {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch (err) {
		return { ok: false, problems: [`audit-orders: not JSON: ${err instanceof Error ? err.message : String(err)}`] };
	}
	const parsed = auditOrdersFileSchema.safeParse(raw);
	return parsed.success ? { ok: true, value: parsed.data } : { ok: false, problems: problemsOf("audit-orders", parsed.error) };
}

/** Parses the books' audit-feed.json text. */
export function parseAuditFeed(json: string): { ok: true; value: AuditFeed } | { ok: false; problems: string[] } {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch (err) {
		return { ok: false, problems: [`audit-feed: not JSON: ${err instanceof Error ? err.message : String(err)}`] };
	}
	const parsed = auditFeedSchema.safeParse(raw);
	return parsed.success ? { ok: true, value: parsed.data } : { ok: false, problems: problemsOf("audit-feed", parsed.error) };
}

/** Joins the console's half and the books' half of month M into audit-M.json (see the header). */
export function assembleAuditInput(orders: z.infer<typeof auditOrdersFileSchema>, feed: AuditFeed, options: AssembleOptions): AssembledAudit {
	const problems: string[] = [];
	if (orders.month !== feed.month) problems.push(`audit-orders is for ${orders.month} but audit-feed is for ${feed.month}`);
	for (const p of feed.problems) problems.push(`audit-feed: ${p} — resolve it in the books (the close issue lists it) and rebuild the feed`);
	if (problems.length) return { ok: false, problems };

	const warnings: string[] = [];
	const byOrder = new Map(orders.documents.map((d) => [d.orderNumber, d]));
	for (const p of feed.payments) {
		if (!p.orderNumber) continue; // the feed already lists such a payment as a problem
		const doc = byOrder.get(p.orderNumber);
		if (!doc) {
			warnings.push(`Stripe payment ${p.transactionRef ?? "?"} of ${p.date} (order ${p.orderNumber}) has no чл. 52о document issued in ${orders.month}; if its document was issued in the next month it is reported there, otherwise a document is missing`);
		} else if (p.transactionRef && doc.paymentMethod === "stripe" && p.transactionRef !== doc.transactionRef) {
			warnings.push(`order ${p.orderNumber}: Stripe paid it with ${p.transactionRef}, document ${doc.number} prints ${doc.transactionRef}`);
		}
	}
	const paid = new Set(feed.payments.map((p) => p.orderNumber).filter((n): n is string => n !== null));
	for (const d of orders.documents) {
		if (d.paymentMethod === "stripe" && !paid.has(d.orderNumber)) {
			warnings.push(`document ${d.number} (order ${d.orderNumber}) has no Stripe payment in the books' feed for ${orders.month}; check the payment was made in the month`);
		}
	}

	const input: AuditInputFile = {
		version: 1,
		month: orders.month,
		creationDate: options.creationDate,
		shop: orders.shop,
		previousNumber: orders.previousNumber,
		documents: orders.documents,
		otherNumbers: orders.otherNumbers,
		refunds: feed.refunds,
	};
	const checked = checkAuditInput(input);
	if (!checked.ok) return { ok: false, problems: checked.problems };
	return { ok: true, input, value: checked.value, warnings };
}

/**
 * One audit line from a document line's figures, in the arithmetic the builder checks: `netCents` is
 * the line's amount at list price before VAT and discount, the unit price is that amount divided by
 * the quantity when it divides to the cent (else the line is reported as one unit of the whole
 * amount, which keeps quantity × price = amount exact), and the VAT is the group's rate on the list
 * amount (art_vat, before the discount; the VAT actually charged is the document's `vatEur`).
 */
export function auditLineOf(name: string, quantity: number, netCents: number, group: TaxGroup): z.input<typeof auditDocumentSchema>["lines"][number] {
	const whole = Number.isInteger(quantity) && quantity > 0 && netCents % quantity === 0;
	const qty = whole ? quantity : 1;
	return {
		name,
		quantity: String(qty),
		unitPriceEur: centsToDecimal(netCents / qty),
		netEur: centsToDecimal(netCents),
		vatEur: centsToDecimal(percentOf(netCents, TAX_GROUP_RATE[group])),
		taxGroup: group,
	};
}
