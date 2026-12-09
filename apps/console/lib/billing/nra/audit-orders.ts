// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// audit-orders-M.json: the console's half of the monthly Наредба Н-18 Приложение № 38 audit file
// (@repo/nra audit-orders.ts says how it joins the books' Stripe feed). The month export
// (`factura:export`) writes it beside facturi-M.json, from the same `factura` rows, so the audit file
// can be built from the export and the books alone, with no database and no secrets.
//
// WHAT EACH DOCUMENT BECOMES:
//  - a Stripe фактура carrying the чл. 52о block (`snapshot.eshop`): one `documents[]` entry, i.e. one
//    <orderenum>. ord_n is the block's order number (the Stripe invoice id), trans_n its transaction
//    reference (the PaymentIntent), the order date the day it was paid in Sofia (the moment the order
//    is placed and paid at checkout, and never after the document's date), the payment method
//    `stripe` (PAYM 4, PROC_ID STEL, audit-input.ts). Each line is reported at its list amount before
//    VAT and discount, with the VAT of its tax group on that amount; the discount, the VAT actually
//    charged and the total are the document's own;
//  - every other number of the series used in the month — a credit note, a manual фактура (the
//    Paddle month, an Enterprise contract), a фактура with no чл. 52о block, an order of 0.00 — goes
//    to `otherNumbers[]` with the reason, so the builder can prove the series has no gap.
// A refund is NOT read from the credit notes: Прил. 38 reports money returned, on the day it was
// returned, which is the books' Stripe feed (`refunds[]`).
//
// It refuses, listing every document, what it cannot report truthfully: a чл. 52о document not in
// euro, a negative line (a proration credit; Прил. 38 has no negative line), lines that do not add up
// to the printed tax base, or an e-shop number that is not the registered one.

import { LEGAL_ENTITY } from "@repo/legal";
import { auditLineOf, type AuditOrdersFile, auditOrdersFileSchema, type Parsed, toCents } from "@repo/nra";
import { minorToDecimal } from "@/lib/billing/factura/export";
import { saleTreatmentOf } from "@/lib/billing/nra/sales-documents";
import type { Factura } from "@/lib/db/schema";

/**
 * The e-shop's domain as registered with the NRA (Прил. 33, field 4.2, filed 09.12.2026, вх. №
 * 2214И1039146: "alethialabs.io"). A change must be notified within 7 days (чл. 52м, ал. 3) and
 * changed here in the same week.
 */
export const ESHOP_DOMAIN = "alethialabs.io";

/** The Н-18 tax group a document's lines default to: "Б" (20 %) when VAT is charged, else "А". */
function defaultGroupOf(doc: Factura): "А" | "Б" {
	return saleTreatmentOf(doc) === "bg_vat_20" ? "Б" : "А";
}

/** Why a number of the series is not an order of the month, or null when it is one. */
function notAnOrder(doc: Factura): string | null {
	const s = doc.snapshot;
	if (doc.kind === "credit_note") return `credit note to ${s.original?.number ?? "?"}${doc.orderNumber ? ` (order ${doc.orderNumber})` : ""}`;
	if (doc.source === "manual") return `manual фактура${s.reference ? ` (${s.reference})` : ""}`;
	if (!s.eshop) return "фактура with no чл. 52о block (not a card payment through the e-shop)";
	if (s.totalMinor === 0) return `order ${s.eshop.orderNumber} of 0.00: no payment, so no sale to report`;
	return null;
}

/** The documents[] entry of one чл. 52о фактура, or the reasons it cannot be one. */
function orderOf(doc: Factura): { ok: true; value: AuditOrdersFile["documents"][number] } | { ok: false; problems: string[] } {
	const s = doc.snapshot;
	const eshop = s.eshop;
	const where = doc.number;
	if (!eshop) return { ok: false, problems: [`${where}: no чл. 52о block`] };
	const problems: string[] = [];
	if (s.currency !== "EUR") problems.push(`${where}: in ${s.currency}; Прил. 38 amounts are in euro and a чл. 52о sale is charged in euro`);
	if (eshop.eshopNumber !== LEGAL_ENTITY.eShopRegistrationNumber) {
		problems.push(`${where}: prints e-shop number ${eshop.eshopNumber}, but the registered one is ${LEGAL_ENTITY.eShopRegistrationNumber}`);
	}
	for (const [i, l] of s.lines.entries()) {
		if (l.amountMinor < 0) problems.push(`${where} line ${i + 1}: a negative line (${minorToDecimal(l.amountMinor, s.currency)}); Прил. 38 has no negative line — report it by hand`);
	}
	const listNet = s.lines.reduce((sum, l) => sum + l.amountMinor, 0);
	const discount = eshop.discountEur ? toCents(eshop.discountEur) : 0;
	if (listNet - discount !== s.taxBaseMinor) {
		problems.push(
			`${where}: the lines (${minorToDecimal(listNet, "EUR")}) less the discount (${minorToDecimal(discount, "EUR")}) are not the printed tax base ${minorToDecimal(s.taxBaseMinor, "EUR")}`,
		);
	}
	if (problems.length) return { ok: false, problems };
	const group = defaultGroupOf(doc);
	return {
		ok: true,
		value: {
			number: doc.number,
			issueDate: doc.issueDate,
			orderNumber: eshop.orderNumber,
			orderDate: eshop.paidOn.date,
			transactionRef: eshop.transactionReference,
			paymentMethod: "stripe",
			treatment: saleTreatmentOf(doc),
			lines: s.lines.map((l) => auditLineOf(l.description, l.quantity, l.amountMinor, l.taxGroup ?? group)),
			discountEur: eshop.discountEur ?? "0",
			vatEur: minorToDecimal(s.vatMinor, "EUR"),
			totalEur: eshop.totalEur,
		},
	};
}

/**
 * audit-orders-M.json for `month` from the documents issued in it, and `previousNumber`, the last
 * number of the series issued before the month (null when none was); or every problem with them.
 */
export function auditOrdersFromFacturi(month: string, documents: readonly Factura[], previousNumber: string | null): Parsed<AuditOrdersFile> {
	const problems: string[] = [];
	const out: AuditOrdersFile = {
		version: 1,
		month,
		shop: {
			eik: LEGAL_ENTITY.registrationNumber,
			vatNumber: LEGAL_ENTITY.vatNumber,
			eShopNumber: LEGAL_ENTITY.eShopRegistrationNumber,
			domain: ESHOP_DOMAIN,
			type: 1,
		},
		previousNumber,
		documents: [],
		otherNumbers: [],
	};
	for (const doc of [...documents].sort((a, b) => a.number.localeCompare(b.number))) {
		const reason = notAnOrder(doc);
		if (reason) {
			out.otherNumbers.push({ number: doc.number, reason });
			continue;
		}
		const order = orderOf(doc);
		if (order.ok) out.documents.push(order.value);
		else problems.push(...order.problems);
	}
	if (problems.length) return { ok: false, problems };
	const parsed = auditOrdersFileSchema.safeParse(out);
	if (!parsed.success) return { ok: false, problems: parsed.error.issues.map((i) => `audit-orders: ${i.path.join(".")}: ${i.message}`) };
	return { ok: true, value: out };
}

/** audit-orders-M.json's bytes: pretty JSON, UTF-8, ending in a newline. */
export function auditOrdersJson(file: AuditOrdersFile): Uint8Array {
	return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`);
}
