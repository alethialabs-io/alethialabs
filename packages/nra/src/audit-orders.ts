// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The two halves of the monthly Наредба Н-18 Приложение № 38 audit file, and how they join.
//
//  - audit-orders-M.json (AuditOrdersFile): what the console's month export (`factura:export`) knows
//    from its `factura` table. The e-shop (ЕИК, VAT number, the NRA's e-shop number RF…, the domain),
//    the last number of the series before the month, one `documents[]` entry per чл. 52о document
//    issued in the month (order number, order date, transaction reference, payment method, the lines
//    at list price with their VAT, the discount, the VAT charged, the total), and every other number
//    of the series the month used (credit notes, manual фактури) so the series is checked for gaps.
//    Written by apps/console/lib/billing/nra/audit-orders.ts.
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

import { z } from "zod";
import {
	type AuditInputFile,
	auditDocumentSchema,
	auditOtherNumberSchema,
	auditRefundSchema,
	auditShopSchema,
	checkAuditInput,
	type ParsedAudit,
	TAX_GROUP_RATE,
	type TaxGroup,
} from "./audit-input";
import { percentOf } from "./month";
import { centsToDecimal } from "./record";

/** YYYY-MM. */
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "a month as YYYY-MM");

/** audit-orders-M.json, version 1: the console's half of the month's audit file. */
export const auditOrdersFileSchema = z.strictObject({
	version: z.literal(1),
	month,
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
	month,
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
