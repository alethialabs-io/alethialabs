// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// facturi-M.json: the month's фактури and credit notes as @repo/nra reads them (its SalesFile). The
// accountant's export writes this file beside the CSV, so the NRA package can be rebuilt from it
// alone with `nra:build` — in the books workflow, with no database and no secrets.
//
// THE TREATMENT each document gets, from what is printed on it (ЗДДС чл. 21, чл. 69, ал. 2):
//  - a Bulgarian recipient → bg_vat_20;
//  - a recipient in another member state with a VAT number of that state → eu_b2b_services_21_2
//    (чл. 21, ал. 2, reverse charge; VIES);
//  - a recipient in another member state with no such number (a consumer) → bg_vat_20: under the
//    EU-wide €10,000 threshold for electronically supplied services (Directive 2006/112/EC,
//    Art. 59c) the place of supply stays in Bulgaria. Card sales go through Paddle, the seller of
//    record, so a direct consumer фактура is rare; the accountant confirms the threshold;
//  - a recipient outside the EU (Paddle.com Market Ltd, UK; Paddle.com Inc., US) → outside_eu_69_2.
// The package re-checks each one (a bg_vat_20 document must carry 20 %; an EU B2B one, no VAT), so
// a document issued before the registration under the чл. 113, ал. 9 ground is not misfiled: its tax
// event precedes the effective date and it is left out of the journals.

import { LEGAL_ENTITY } from "@repo/legal";
import {
	auditLineOf,
	type AuditOrdersFile,
	auditOrdersFileSchema,
	checkSalesFile,
	euVatNumberOf,
	isEuCountry,
	type Parsed,
	type SalesDocument,
	type SalesFile,
	type SalesFileInput,
	toCents,
} from "@repo/nra";
import { minorToDecimal } from "@/lib/billing/factura/export";
import type { Factura } from "@/lib/db/schema";

/** The recipient's VAT number of `country` among the document's printed identifiers, or null. */
function vatNumberOf(doc: Factura, country: string): string | null {
	for (const id of doc.snapshot.recipient.identifiers) {
		const vat = euVatNumberOf(id.value, country);
		if (vat) return vat;
	}
	return null;
}

/** A Bulgarian recipient's ЕИК (9 or 13 digits) or ЕГН (10), when printed. */
function localIdOf(doc: Factura): string | null {
	for (const id of doc.snapshot.recipient.identifiers) {
		const digits = id.value.replace(/\s/g, "");
		if (/^(\d{9}|\d{10}|\d{13})$/.test(digits)) return digits;
	}
	return null;
}

/** The treatment of `doc` (see the header), given the recipient's VAT number of its own member state. */
function treatmentOf(doc: Factura, euVat: string | null): SalesDocument["treatment"] {
	const country = doc.snapshot.recipient.country;
	if (country === "BG") return "bg_vat_20";
	if (isEuCountry(country)) return euVat ? "eu_b2b_services_21_2" : "bg_vat_20";
	return "outside_eu_69_2";
}

/** The treatment of `doc` as facturi-M.json records it; the Прил. 38 file derives each line's default tax group from it. */
export function saleTreatmentOf(doc: Factura): SalesDocument["treatment"] {
	const country = doc.snapshot.recipient.country;
	return treatmentOf(doc, country !== "BG" ? vatNumberOf(doc, country) : null);
}

/** One document as the package reads it; null when a non-EUR document has no EUR equivalent. */
function salesDocument(doc: Factura): SalesFileInput["documents"][number] | null {
	const s = doc.snapshot;
	const eur = s.eurEquivalent;
	if (s.currency !== "EUR" && !eur) return null;
	const country = s.recipient.country;
	const euVat = country !== "BG" ? vatNumberOf(doc, country) : null;
	return {
		kind: doc.kind === "credit_note" ? "credit_note" : "invoice",
		number: doc.number,
		issueDate: doc.issueDate,
		chargeableDate: doc.chargeableDate,
		recipient: {
			name: s.recipient.name,
			country,
			vatNumber: country === "BG" ? vatNumberOf(doc, "BG") : euVat,
			localId: country === "BG" ? localIdOf(doc) : null,
		},
		description: s.lines[0]?.description ?? "Услуга",
		treatment: treatmentOf(doc, euVat),
		currency: s.currency,
		amount: minorToDecimal(s.taxBaseMinor, s.currency),
		eurRate: s.currency === "EUR" ? null : (eur?.rate ?? null),
		netEur: minorToDecimal(s.currency === "EUR" ? s.taxBaseMinor : (eur?.taxBaseEurMinor ?? 0), "EUR"),
		vatEur: minorToDecimal(s.currency === "EUR" ? s.vatMinor : (eur?.vatEurMinor ?? 0), "EUR"),
		original: s.original,
	};
}

/** facturi-M.json for `month` from its documents, or every problem with them. */
export function salesFileFromFacturi(month: string, documents: readonly Factura[]): Parsed<SalesFile> {
	const problems: string[] = [];
	const rows: SalesFileInput["documents"] = [];
	for (const doc of [...documents].sort((a, b) => a.number.localeCompare(b.number))) {
		const row = salesDocument(doc);
		if (row) rows.push(row);
		else problems.push(`${doc.number}: in ${doc.snapshot.currency} with no EUR equivalent on the document`);
	}
	if (problems.length) return { ok: false, problems };
	return checkSalesFile({ version: 1, month, documents: rows });
}

/** facturi-M.json's bytes: pretty JSON, UTF-8, ending in a newline. */
export function salesFileJson(file: SalesFile): Uint8Array {
	return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`);
}

// ── audit-orders-M.json ─────────────────────────────────────────────────────────────────────────
//
// audit-orders-M.json: the console's half of the monthly Наредба Н-18 Приложение № 38 audit file
// (@repo/nra audit-input.ts `assembleAuditInput` says how it joins the books' Stripe feed). The month export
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
