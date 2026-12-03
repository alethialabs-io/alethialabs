// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The element names and their order follow the published schema dex_audit.xsd (tests/dex-audit/
// README.md) and, for the order inside its xs:all groups, the MIT-licensed
// escapeboy/nra-audit-generator (lib/XmlConverter.php), which was read for reference; no code was
// copied from it or from any GPL implementation.
//
//   MIT License — Copyright (c) 2020 Nikola Katsarov (escapeboy/nra-audit-generator)
//
// The monthly standardised audit file of Наредба Н-18, Приложение № 38, for an e-shop under чл. 3,
// ал. 17 (чл. 52т, ал. 2–3): one <orderenum> per order with a чл. 52о document in the month, and one
// <rorderenum> per order refunded in the month. Due by the 15th of the next month.
//
// Three outcomes, never a fourth:
//  - "file": the XML (as declared, and a UTF-8 rendering for XSD validation) and its bytes;
//  - "no_file": the month has no orders. The XSD requires at least one <orderenum>, so a valid file
//    cannot exist, and none is due (NRA infocenter reply of 2026-12-02: no audit file is filed for a
//    calendar month with no orders); the reason says so, and names any refund that goes unreported;
//  - "refused": the input contradicts itself or the schema — a gap or duplicate in the document
//    series, a date outside the month, amounts that do not add up, a value too long for its element.
//
// Прил. 38 has no tax-group element: a line's Н-18 tax group decides its art_vat_rate, and the
// totals per group are returned for the чл. 27, ал. 6 register.

import {
	type AuditDocument,
	type AuditInput,
	type AuditLine,
	paymOf,
	REFUND_METHODS,
	TAX_GROUP_RATE,
	type TaxGroup,
} from "./audit-input";
import { toCents } from "./input";
import { monthWindow, percentOf } from "./month";
import { centsToDecimal, encodeCp1251, NraError, toCp1251Text } from "./record";

/** The encodings the file can declare. windows-1251 is what the public plugins write. */
export type AuditEncoding = "windows-1251" | "UTF-8";

/** Totals of one tax group across the month's orders, in euro cents. */
export interface TaxGroupTotal {
	group: TaxGroup;
	ratePercent: number;
	net: number;
	vat: number;
}

/**
 * The figures of a built file, in euro cents, for the operator's summary. `net` is the taxable amount
 * actually sold (list price less discounts, Σ ord_total1 − ord_disc), `vat` the VAT actually charged
 * (Σ ord_vat) and `gross` what the buyers paid (Σ ord_total2); `discount` is Σ ord_disc.
 */
export interface AuditTotals {
	orders: number;
	net: number;
	discount: number;
	vat: number;
	gross: number;
	refunds: number;
	refunded: number;
	byTaxGroup: TaxGroupTotal[];
}

/** What `buildAuditFile` returns. */
export type AuditFileResult =
	| {
			status: "file";
			/** The XML as it is submitted, with the declared encoding in its prolog. */
			xml: string;
			/** `xml` encoded as declared: the bytes to upload. */
			bytes: Uint8Array;
			/** The same document declared as UTF-8, for an XSD validator that reads UTF-8 only. */
			utf8Xml: string;
			/** A suggested name: audit-<e_shop_n>-<YYYY>-<MM>.xml. */
			fileName: string;
			/** The last day to submit it (чл. 52т, ал. 3: by the 15th of the next month). */
			dueDate: string;
			totals: AuditTotals;
			/** Things the reviewer should know: a cut name, a merged refund, an unchecked series start. */
			notes: string[];
	  }
	| { status: "no_file"; reason: string; dueDate: string; notes: string[] }
	| { status: "refused"; problems: string[] };

/** Options of a build. */
export interface AuditBuildOptions {
	/** The encoding the file declares and is encoded in; windows-1251 by default. */
	encoding?: AuditEncoding;
}

/** The 15th of the month after `month` (YYYY-MM). */
export function auditDueDate(month: string): string {
	const [y, m] = month.split("-").map(Number);
	const next = (m ?? 1) === 12 ? `${(y ?? 0) + 1}-01` : `${y}-${String((m ?? 1) + 1).padStart(2, "0")}`;
	return `${next}-15`;
}

/** True when `iso` (YYYY-MM-DD) is a real calendar date. */
function isRealDate(iso: string): boolean {
	const d = new Date(`${iso}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/** XML text content with the five predefined entities escaped. */
function escapeXml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** A quantity string as hundredths: "1" → 100, "2.5" → 250. */
function toHundredths(value: string): number {
	return toCents(value);
}

/** quantity (hundredths) × unit price (cents), rounded half away from zero to the cent. */
function lineNet(quantityHundredths: number, unitCents: number): number {
	return Math.floor((quantityHundredths * unitCents + 50) / 100);
}

/** One validated line, in cents. */
interface Line {
	name: string;
	quantity: number;
	unit: number;
	net: number;
	vat: number;
	group: TaxGroup;
	rate: number;
}

/**
 * One validated order, in cents, as Прил. 38 reports it: `net` is ord_total1 (Σ the lines at list
 * price, "без отстъпка и без ДДС"), `discount` ord_disc, `vat` ord_vat (the VAT actually charged, on
 * the discounted base), and ord_total2 = net − discount + vat.
 */
interface Order {
	doc: AuditDocument;
	lines: Line[];
	group: TaxGroup;
	net: number;
	discount: number;
	vat: number;
	paym: number;
}

/** One refund row after merging refunds of the same order. */
interface RefundRow {
	orderNumber: string;
	amount: number;
	date: string;
	method: number;
}

/** The default tax group of a document's lines, from its treatment: "Б" with 20 % VAT, else the configured no-VAT group. */
export function auditTaxGroupOf(doc: AuditDocument, input: AuditInput): TaxGroup {
	return doc.treatment === "bg_vat_20" ? "Б" : input.taxGroups.noVatCharged;
}

/** The text of a free-text element, made writable in `encoding` and cut to `max` characters. */
function freeText(text: string, max: number, encoding: AuditEncoding, where: string, notes: string[]): string {
	const printable = encoding === "windows-1251" ? toCp1251Text(text) : { text: text.replace(/\s+/g, " ").trim(), changed: false };
	if (printable.changed) notes.push(`${where}: "${text}" was written as "${printable.text}" (characters outside ${encoding})`);
	if (printable.text.length <= max) return printable.text;
	const cut = printable.text.slice(0, max).trimEnd();
	notes.push(`${where}: cut to the XSD's ${max} characters ("${cut}")`);
	return cut;
}

/** An identifier written as is: refused when it holds a character `encoding` cannot carry. */
function identifier(text: string, encoding: AuditEncoding, where: string, problems: string[]): string {
	if (encoding === "windows-1251") {
		try {
			encodeCp1251(text);
		} catch (err) {
			problems.push(`${where}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return text;
}

/** Checks the series of numbers used in the month: no duplicate, no gap, and the start when known. */
function checkSeries(input: AuditInput, problems: string[], notes: string[]): void {
	const used = new Map<string, string>();
	const take = (number: string, what: string): void => {
		const earlier = used.get(number);
		if (earlier) problems.push(`document number ${number} is used twice: ${earlier} and ${what}`);
		else used.set(number, what);
	};
	for (const d of input.documents) take(d.number, `order ${d.orderNumber}`);
	for (const o of input.otherNumbers) take(o.number, o.reason);
	const numbers = [...used.keys()].map(Number).sort((a, b) => a - b);
	if (numbers.some((n) => n === 0)) problems.push("document number 0000000000 is not a number of the series (it starts at 0000000001)");
	const pad = (n: number): string => String(n).padStart(10, "0");
	for (let i = 1; i < numbers.length; i++) {
		const prev = numbers[i - 1] ?? 0;
		const cur = numbers[i] ?? 0;
		if (cur !== prev + 1) {
			const missing = cur - prev - 1;
			problems.push(
				`the series has a gap: ${missing === 1 ? `${pad(prev + 1)} is` : `${pad(prev + 1)}–${pad(cur - 1)} (${missing} numbers) are`} missing between ${pad(prev)} and ${pad(cur)}; list every number used in the month (documents, or otherNumbers with a reason)`,
			);
		}
	}
	const first = numbers[0];
	if (input.previousNumber === null) {
		if (first !== undefined) notes.push(`the series' first number this month (${pad(first)}) was not checked against the previous month: previousNumber is not given`);
	} else if (first !== undefined && first !== Number(input.previousNumber) + 1) {
		problems.push(`the month's first number is ${pad(first)}, but the previous month ended at ${input.previousNumber}: expected ${pad(Number(input.previousNumber) + 1)}`);
	}
}

/** Validates one line; pushes problems, returns the line in cents. */
function checkLine(line: AuditLine, defaultGroup: TaxGroup, where: string, problems: string[]): Line {
	const group = line.taxGroup ?? defaultGroup;
	if (line.taxGroup !== undefined && line.taxGroup !== defaultGroup) {
		problems.push(`${where}: tax group "${line.taxGroup}" disagrees with the document's treatment, which gives "${defaultGroup}"`);
	}
	const rate = TAX_GROUP_RATE[group];
	const quantity = toHundredths(line.quantity);
	const unit = toCents(line.unitPriceEur);
	const net = toCents(line.netEur);
	const vat = toCents(line.vatEur);
	if (quantity <= 0) problems.push(`${where}: quantity must be greater than zero`);
	const expectedNet = lineNet(quantity, unit);
	if (net !== expectedNet) problems.push(`${where}: netEur ${line.netEur} is not quantity × unitPriceEur (${centsToDecimal(expectedNet)})`);
	const expectedVat = percentOf(net, rate);
	if (vat !== expectedVat) problems.push(`${where}: vatEur ${line.vatEur} is not ${rate} % of ${line.netEur} (${centsToDecimal(expectedVat)}) for tax group "${group}"`);
	return { name: line.name, quantity, unit, net, vat, group, rate };
}

/**
 * The order's VAT actually charged (ord_vat), on the discounted base `taxable`. Without a discount it
 * is the sum of the lines' VAT, as before. With one, the lines still carry their pre-discount VAT
 * (art_vat, as on a fiscal receipt: the discount lives only in ord_disc), so ord_vat is the group's
 * rate on the discounted base, or the document's own `vatEur` (what Stripe charged, rounded per line)
 * when it is within one cent per line of that.
 */
function orderVat(doc: AuditDocument, lines: Line[], group: TaxGroup, taxable: number, where: string, problems: string[]): number {
	const rate = TAX_GROUP_RATE[group];
	const expected = toCents(doc.discountEur) === 0 ? lines.reduce((s, l) => s + l.vat, 0) : percentOf(taxable, rate);
	if (doc.vatEur === undefined) return expected;
	const given = toCents(doc.vatEur);
	const tolerance = rate === 0 ? 0 : Math.max(1, lines.length);
	if (Math.abs(given - expected) > tolerance) {
		problems.push(`${where}: vatEur ${doc.vatEur} is not ${rate} % of the discounted net ${centsToDecimal(taxable)} (${centsToDecimal(expected)})`);
	}
	return given;
}

/** Validates the month's documents; returns the orders in document-number order. */
function checkOrders(input: AuditInput, problems: string[]): Order[] {
	const w = monthWindow(input.month);
	const orders: Order[] = [];
	const seenOrders = new Map<string, string>();
	for (const doc of input.documents) {
		const where = `document ${doc.number}`;
		if (!isRealDate(doc.issueDate)) problems.push(`${where}: issueDate "${doc.issueDate}" is not a date`);
		if (!isRealDate(doc.orderDate)) problems.push(`${where}: orderDate "${doc.orderDate}" is not a date`);
		if (doc.issueDate < w.firstDay || doc.issueDate > w.lastDay) problems.push(`${where}: issueDate ${doc.issueDate} is outside ${input.month}`);
		if (doc.orderDate > doc.issueDate) problems.push(`${where}: orderDate ${doc.orderDate} is after the document's date ${doc.issueDate}`);
		const other = seenOrders.get(doc.orderNumber);
		if (other) problems.push(`${where}: order ${doc.orderNumber} already has document ${other}; one document per order`);
		else seenOrders.set(doc.orderNumber, doc.number);
		const paym = paymOf(doc.paymentMethod, input.stripe);
		if (paym === 4 && input.stripe.procId === null) problems.push(`${where}: PAYM 4 requires stripe.procId (PROC_ID is mandatory for a payment-service provider)`);
		const group = auditTaxGroupOf(doc, input);
		const lines = doc.lines.map((l, i) => checkLine(l, group, `${where} line ${i + 1}`, problems));
		const net = lines.reduce((s, l) => s + l.net, 0);
		const discount = toCents(doc.discountEur);
		if (discount > net) problems.push(`${where}: discountEur ${doc.discountEur} is more than the order's list net (${centsToDecimal(net)})`);
		const vat = orderVat(doc, lines, group, net - discount, where, problems);
		if (toCents(doc.totalEur) !== net - discount + vat) {
			problems.push(
				`${where}: totalEur ${doc.totalEur} is not ord_total1 − ord_disc + ord_vat (${centsToDecimal(net)} − ${centsToDecimal(discount)} + ${centsToDecimal(vat)} = ${centsToDecimal(net - discount + vat)})`,
			);
		}
		if (net - discount + vat <= 0) problems.push(`${where}: an order of 0.00 is not a sale; leave it out or list its number in otherNumbers`);
		orders.push({ doc, lines, group, net, discount, vat, paym });
	}
	return orders.sort((a, b) => a.doc.number.localeCompare(b.doc.number));
}

/** Validates and merges the month's refunds: one row per order, amounts summed, the last date kept. */
function checkRefunds(input: AuditInput, problems: string[], notes: string[]): RefundRow[] {
	const w = monthWindow(input.month);
	const rows = new Map<string, RefundRow>();
	for (const [i, r] of input.refunds.entries()) {
		const where = `refund ${i + 1} (order ${r.orderNumber})`;
		if (!isRealDate(r.date)) problems.push(`${where}: date "${r.date}" is not a date`);
		if (r.date < w.firstDay || r.date > w.lastDay) problems.push(`${where}: date ${r.date} is outside ${input.month}; a refund is reported in the month the money was returned`);
		const amount = toCents(r.amountEur);
		if (amount <= 0) problems.push(`${where}: amountEur must be greater than zero`);
		const method = REFUND_METHODS[r.method];
		const prior = rows.get(r.orderNumber);
		if (!prior) {
			rows.set(r.orderNumber, { orderNumber: r.orderNumber, amount, date: r.date, method });
			continue;
		}
		if (prior.method !== method) {
			problems.push(`${where}: order ${r.orderNumber} has refunds by two methods in one month; the file has one r_paym per returned order`);
			continue;
		}
		prior.amount += amount;
		if (r.date > prior.date) prior.date = r.date;
		notes.push(`order ${r.orderNumber}: refunds merged into one returned order of ${centsToDecimal(prior.amount)}, dated ${prior.date}`);
	}
	return [...rows.values()].sort((a, b) => (a.date === b.date ? a.orderNumber.localeCompare(b.orderNumber) : a.date.localeCompare(b.date)));
}

/** `xml` as cp-1251 bytes. encodeCp1251 refuses a tab (it guards fixed-width records), so the indentation's tabs are joined back in here. */
function encodeXmlCp1251(xml: string): Uint8Array {
	const parts = xml.split("\t").map(encodeCp1251);
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + parts.length - 1);
	let at = 0;
	for (const [i, part] of parts.entries()) {
		if (i > 0) out[at++] = 0x09;
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** Indentation for nesting depth `depth`. */
function tabs(depth: number): string {
	return "\t".repeat(depth);
}

/** One element with text content at `depth`. */
function el(depth: number, name: string, text: string): string {
	return `${tabs(depth)}<${name}>${escapeXml(text)}</${name}>`;
}

/** The XML body (without the prolog) of a validated month. */
function renderBody(input: AuditInput, orders: Order[], refunds: RefundRow[], encoding: AuditEncoding, problems: string[], notes: string[]): string[] {
	const [year, mon] = input.month.split("-");
	const out: string[] = ["<audit>"];
	out.push(el(1, "eik", input.shop.eik));
	out.push(el(1, "e_shop_n", identifier(input.shop.eShopNumber, encoding, "shop.eShopNumber", problems)));
	out.push(el(1, "domain_name", identifier(input.shop.domain, encoding, "shop.domain", problems)));
	out.push(el(1, "creation_date", input.creationDate));
	out.push(el(1, "mon", mon ?? ""));
	out.push(el(1, "god", year ?? ""));
	out.push(el(1, "e_shop_type", String(input.shop.type)));
	out.push(`${tabs(1)}<order>`);
	for (const o of orders) {
		const d = o.doc;
		const where = `document ${d.number}`;
		out.push(`${tabs(2)}<orderenum>`);
		out.push(el(3, "ord_n", identifier(d.orderNumber, encoding, `${where} orderNumber`, problems)));
		out.push(el(3, "ord_d", d.orderDate));
		out.push(el(3, "doc_n", d.number));
		out.push(el(3, "doc_date", d.issueDate));
		out.push(`${tabs(3)}<art>`);
		for (const [i, l] of o.lines.entries()) {
			out.push(`${tabs(4)}<artenum>`);
			out.push(el(5, "art_name", freeText(l.name, 200, encoding, `${where} line ${i + 1}`, notes)));
			out.push(el(5, "art_quant", centsToDecimal(l.quantity)));
			out.push(el(5, "art_price", centsToDecimal(l.unit)));
			out.push(el(5, "art_vat_rate", String(l.rate)));
			out.push(el(5, "art_vat", centsToDecimal(l.vat)));
			out.push(el(5, "art_sum", centsToDecimal(l.net + l.vat)));
			out.push(`${tabs(4)}</artenum>`);
		}
		out.push(`${tabs(3)}</art>`);
		out.push(el(3, "ord_total1", centsToDecimal(o.net)));
		out.push(el(3, "ord_disc", centsToDecimal(o.discount)));
		out.push(el(3, "ord_vat", centsToDecimal(o.vat)));
		out.push(el(3, "ord_total2", centsToDecimal(o.net - o.discount + o.vat)));
		out.push(el(3, "paym", String(o.paym)));
		const viaStripe = d.paymentMethod === "stripe";
		if (viaStripe && o.paym === 2 && input.stripe.posNumber !== null) {
			out.push(el(3, "pos_n", identifier(input.stripe.posNumber, encoding, "stripe.posNumber", problems)));
		}
		out.push(el(3, "trans_n", identifier(d.transactionRef, encoding, `${where} transactionRef`, problems)));
		if (viaStripe && input.stripe.procId !== null) out.push(el(3, "proc_id", identifier(input.stripe.procId, encoding, "stripe.procId", problems)));
		out.push(`${tabs(2)}</orderenum>`);
	}
	out.push(`${tabs(1)}</order>`);
	out.push(el(1, "r_ord", String(refunds.length)));
	out.push(el(1, "r_total", centsToDecimal(refunds.reduce((s, r) => s + r.amount, 0))));
	if (refunds.length) {
		out.push(`${tabs(1)}<rorder>`);
		for (const r of refunds) {
			out.push(`${tabs(2)}<rorderenum>`);
			out.push(el(3, "r_ord_n", identifier(r.orderNumber, encoding, `refund of order ${r.orderNumber}`, problems)));
			out.push(el(3, "r_amount", centsToDecimal(r.amount)));
			out.push(el(3, "r_date", r.date));
			out.push(el(3, "r_paym", String(r.method)));
			out.push(`${tabs(2)}</rorderenum>`);
		}
		out.push(`${tabs(1)}</rorder>`);
	}
	out.push("</audit>");
	return out;
}

/** The month's totals, per tax group in А, Б, В, Г order. */
function totalsOf(orders: Order[], refunds: RefundRow[]): AuditTotals {
	// Every line of an order is in the order's one group (checkLine refuses another), so the order's
	// discounted base and VAT go to that group whole.
	const groups = new Map<TaxGroup, TaxGroupTotal>();
	for (const o of orders) {
		const t = groups.get(o.group) ?? { group: o.group, ratePercent: TAX_GROUP_RATE[o.group], net: 0, vat: 0 };
		t.net += o.net - o.discount;
		t.vat += o.vat;
		groups.set(o.group, t);
	}
	const net = orders.reduce((s, o) => s + o.net - o.discount, 0);
	const discount = orders.reduce((s, o) => s + o.discount, 0);
	const vat = orders.reduce((s, o) => s + o.vat, 0);
	return {
		orders: orders.length,
		net,
		discount,
		vat,
		gross: net + vat,
		refunds: refunds.length,
		refunded: refunds.reduce((s, r) => s + r.amount, 0),
		byTaxGroup: [...groups.values()].sort((a, b) => a.group.localeCompare(b.group, "bg")),
	};
}

/**
 * The Приложение № 38 audit file of `input`'s month. Pure and deterministic: the same input gives
 * the same bytes (the creation date is an input). Refuses rather than writes a file the NRA's
 * logical and arithmetic check, or the XSD, would reject; returns "no_file" for a month without
 * orders, which the XSD cannot express.
 */
export function buildAuditFile(input: AuditInput, options: AuditBuildOptions = {}): AuditFileResult {
	const encoding = options.encoding ?? "windows-1251";
	const problems: string[] = [];
	const notes: string[] = [];
	const w = monthWindow(input.month);
	const due = auditDueDate(input.month);
	if (!isRealDate(input.creationDate)) problems.push(`creationDate "${input.creationDate}" is not a date`);
	else if (input.creationDate <= w.lastDay) problems.push(`creationDate ${input.creationDate} is not after ${w.lastDay}: the file is built once the month is over`);
	if (input.shop.vatNumber !== undefined && input.shop.vatNumber !== `BG${input.shop.eik}`) {
		problems.push(`shop.vatNumber ${input.shop.vatNumber} is not "BG" + shop.eik (${input.shop.eik})`);
	}
	checkSeries(input, problems, notes);
	const orders = checkOrders(input, problems);
	const refunds = checkRefunds(input, problems, notes);
	if (problems.length) return { status: "refused", problems };
	if (orders.length === 0) {
		const lost = refunds.length
			? ` ${refunds.length} refund(s) of ${centsToDecimal(refunds.reduce((s, r) => s + r.amount, 0))} EUR in total therefore cannot be reported in a file for this month (${refunds.map((r) => r.orderNumber).join(", ")}); ask the accountant how to report them.`
			: "";
		return {
			status: "no_file",
			reason: `${input.month} has no orders with a чл. 52о document. dex_audit.xsd requires at least one <orderenum>, so no valid file can be built, and none is due: the NRA confirmed in writing on 2026-12-02 that no standardised audit file is filed for a calendar month with no orders.${lost}`,
			dueDate: due,
			notes,
		};
	}
	if (input.creationDate > due) notes.push(`creationDate ${input.creationDate} is after the due date ${due}`);
	let body: string[];
	try {
		body = renderBody(input, orders, refunds, encoding, problems, notes);
	} catch (err) {
		if (err instanceof NraError) return { status: "refused", problems: [err.message] };
		throw err;
	}
	if (problems.length) return { status: "refused", problems };
	const text = `${body.join("\n")}\n`;
	const xml = `<?xml version="1.0" encoding="${encoding}"?>\n${text}`;
	const utf8Xml = `<?xml version="1.0" encoding="UTF-8"?>\n${text}`;
	const bytes = encoding === "windows-1251" ? encodeXmlCp1251(xml) : new TextEncoder().encode(xml);
	const [year, mon] = input.month.split("-");
	return {
		status: "file",
		xml,
		bytes,
		utf8Xml,
		fileName: `audit-${input.shop.eShopNumber}-${year}-${mon}.xml`,
		dueDate: due,
		totals: totalsOf(orders, refunds),
		notes,
	};
}
