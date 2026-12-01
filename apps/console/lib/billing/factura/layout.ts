// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Every string printed on a фактура, in reading order, computed from its snapshot (#7368). The PDF
// component (document.tsx) lays these out and prints nothing else, so the golden test of this
// model is a test of the document's text. Labels are Bulgarian first, English second: the document
// is Bulgarian (Art. 114 ЗДДС), and most recipients read English.

import { formatMoney } from "@repo/format";
import type { FacturaLine, FacturaParty, FacturaSnapshot } from "@/types/jsonb.types";

/** A labelled value, e.g. the issue date. */
export interface LayoutPair {
	label: string;
	value: string;
}

/** One party block on the document. */
interface LayoutParty {
	heading: string;
	lines: string[];
}

/** The printed content of one фактура. */
export interface FacturaLayout {
	title: string;
	number: string;
	dates: LayoutPair[];
	supplier: LayoutParty;
	recipient: LayoutParty;
	table: { header: string[]; rows: string[][] };
	totals: LayoutPair[];
	/** The Art. 114(5) block; null for an EUR document. */
	eur: { totals: LayoutPair[]; rate: string } | null;
	notes: string[];
	/**
	 * The Наредба Н-18 чл. 52о block of an e-shop document: its printed lines and the QR code's
	 * payload (Прил. 18а). Null on every other document.
	 */
	eshop: { lines: string[]; qrPayload: string; qrCaption: string } | null;
}

/** YYYY-MM-DD → DD.MM.YYYY, the Bulgarian date form. */
function bgDate(iso: string): string {
	const [y, m, d] = iso.split("-");
	return `${d}.${m}.${y}`;
}

/** An amount in `currency`'s minor unit, through the console's one money formatter. */
function amount(minor: number, currency: string): string {
	return formatMoney(minor, currency);
}

const BG_REGION = new Intl.DisplayNames(["bg"], { type: "region" });
const EN_REGION = new Intl.DisplayNames(["en"], { type: "region" });

/** A country as "Bulgarian / English", e.g. "Германия / Germany"; the code itself if unknown. */
function countryName(code: string): string {
	try {
		const bg = BG_REGION.of(code);
		const en = EN_REGION.of(code);
		return bg && en && bg !== code ? `${bg} / ${en}` : code;
	} catch {
		return code;
	}
}

/** The lines of one party block. */
function partyLines(p: FacturaParty): string[] {
	return [
		p.name,
		...p.addressLines,
		countryName(p.country),
		...p.identifiers.map((i) => `${i.label}: ${i.value}`),
	];
}

/** The description cell of a line, with its service period when it has one. */
function describe(description: string, start: string | null, end: string | null): string {
	return start && end ? `${description} (${bgDate(start)} – ${bgDate(end)})` : description;
}

/** The VAT total's label, with the rate when VAT is charged (Art. 114(1), point 11). */
function vatLabel(ratePercent: number | null | undefined): string {
	return ratePercent ? `ДДС ${ratePercent}% / VAT ${ratePercent}%` : "ДДС / VAT";
}

/**
 * How the document is settled. A Stripe document (and every row written before L6b, which has no
 * `source`) was paid or refunded through Stripe; a manual one is settled by bank transfer — the
 * Paddle payout, an Enterprise customer's transfer.
 */
function paymentNote(s: FacturaSnapshot): string {
	if (s.source === "manual") {
		return s.original ? "Уреждане по банков път / Settled by bank transfer" : "Плащане по банков път / Payment by bank transfer";
	}
	return s.original ? "Възстановено чрез Stripe / Refunded via Stripe" : "Платено чрез Stripe / Paid via Stripe";
}

/** What a document prints where a rate or a VAT amount would stand when it may print neither. */
const NO_VAT_STATED = "—";

/**
 * True when the document may state neither a VAT rate nor a VAT amount. ЗДДС чл. 114, ал. 4: when the
 * tax is due by the RECIPIENT, "във фактурата не се посочват размерът на данъка и данъчната ставка";
 * the document says "обратно начисляване" and its ground instead (both are in the ground text,
 * vat-treatment.ts `GROUND_EU_REVERSE_CHARGE`). A service whose place of supply is outside Bulgaria
 * (`outside_scope`) carries no Bulgarian tax either, and is printed the same way so it does not read as
 * a zero-rated supply (research: stripe-direct-open-questions-2026-12.md §12).
 */
export function statesNoVat(s: Pick<FacturaSnapshot, "vatTreatment">): boolean {
	return s.vatTreatment === "eu_reverse_charge" || s.vatTreatment === "outside_scope";
}

/**
 * The tax-group cell of a line: the Н-18 group and its rate, e.g. "Б (20%)"; the group alone on a
 * document that may state no rate (`statesNoVat`), e.g. "А".
 */
function taxGroupCell(l: FacturaLine, noVat: boolean): string {
	if (noVat) return l.taxGroup ?? "";
	return `${l.taxGroup ?? ""} (${l.vatRatePercent ?? 0}%)`;
}

/**
 * The line table. A registered supplier's document (its lines carry a tax group) prints the Н-18 tax
 * group and the VAT of every line (чл. 52о, ал. 1, т. 5; Art. 114(1), points 10-11), except that a
 * reverse-charge or outside-scope document prints the group alone and no VAT (`statesNoVat`); every
 * earlier document keeps its five columns, so it renders exactly as it was issued.
 */
function lineTable(s: FacturaSnapshot): FacturaLayout["table"] {
	const withVat = s.lines.some((l) => l.taxGroup);
	const noVat = statesNoVat(s);
	if (!withVat) {
		return {
			header: ["№", "Вид на услугата / Service", "Кол. / Qty", "Ед. цена / Unit price", "Стойност / Amount"],
			rows: s.lines.map((l, i) => [
				String(i + 1),
				describe(l.description, l.periodStart, l.periodEnd),
				String(l.quantity),
				amount(l.unitAmountMinor, s.currency),
				amount(l.amountMinor, s.currency),
			]),
		};
	}
	return {
		header: [
			"№",
			"Вид на услугата / Service",
			"Кол. / Qty",
			"Ед. цена / Unit price",
			"ДДС група / Tax group",
			"ДДС / VAT",
			"Стойност / Amount",
		],
		rows: s.lines.map((l, i) => [
			String(i + 1),
			describe(l.description, l.periodStart, l.periodEnd),
			String(l.quantity),
			amount(l.unitAmountMinor, s.currency),
			taxGroupCell(l, noVat),
			noVat ? NO_VAT_STATED : amount(l.vatMinor ?? 0, s.currency),
			amount(l.amountMinor, s.currency),
		]),
	};
}

/** The чл. 52о block of an e-shop document (Наредба Н-18), or null. */
function eshopBlock(s: FacturaSnapshot): FacturaLayout["eshop"] {
	const e = s.eshop;
	if (!e) return null;
	return {
		lines: [
			`Номер на електронния магазин / E-shop No.: ${e.eshopNumber}`,
			`Номер на поръчката / Order No.: ${e.orderNumber}`,
			`Референтен номер на трансакцията / Transaction reference: ${e.transactionReference}`,
			`Начин на плащане / Payment method: ${e.paymentMethod.label}`,
			`Дата и час на плащане / Paid on: ${bgDate(e.paidOn.date)} ${e.paidOn.time}`,
		],
		qrPayload: e.qrPayload,
		qrCaption: "Документ по чл. 52о от Наредба № Н-18/2006 г. / Document under Art. 52o of Ordinance N-18/2006",
	};
}

/** The printed content of the фактура or credit note `s` (a credit note has `original` set). */
export function facturaLayout(s: FacturaSnapshot): FacturaLayout {
	const eur = s.eurEquivalent;
	const noVat = statesNoVat(s);
	return {
		title: `${s.documentName} / ${s.original ? "Credit note" : "Invoice"}`,
		number: `№ ${s.number}`,
		dates: [
			{ label: "Дата на издаване / Date of issue", value: bgDate(s.issueDate) },
			{ label: "Дата на данъчното събитие / Chargeable date", value: bgDate(s.chargeableDate) },
			...(s.original
				? [{ label: "Към фактура / Corrects invoice", value: `№ ${s.original.number} от ${bgDate(s.original.issueDate)}` }]
				: []),
		],
		supplier: { heading: "Доставчик / Supplier", lines: partyLines(s.supplier) },
		recipient: { heading: "Получател / Recipient", lines: partyLines(s.recipient) },
		table: lineTable(s),
		totals: [
			{ label: "Данъчна основа / Taxable amount", value: amount(s.taxBaseMinor, s.currency) },
			{ label: vatLabel(s.vatRatePercent), value: noVat ? NO_VAT_STATED : amount(s.vatMinor, s.currency) },
			{
				label: s.original ? "Сума за възстановяване / Amount refunded" : "Сума за плащане / Amount payable",
				value: amount(s.totalMinor, s.currency),
			},
		],
		eur: eur
			? {
					totals: [
						{ label: "Данъчна основа в EUR / Taxable amount in EUR", value: amount(eur.taxBaseEurMinor, "EUR") },
						{ label: "ДДС в EUR / VAT in EUR", value: noVat ? NO_VAT_STATED : amount(eur.vatEurMinor, "EUR") },
					],
					rate: `Курс / Rate: 1 ${s.currency} = ${eur.rate} EUR (${eur.source.split(":")[0]}, ${bgDate(eur.rateDate)})`,
				}
			: null,
		notes: [
			...(s.reason ? [`Основание за издаване / Reason for issue: ${s.reason}`] : []),
			...(s.noVatGround ? [`Основание за неначисляване на ДДС / Ground for not charging VAT: ${s.noVatGround}`] : []),
			paymentNote(s),
			...(s.stripeInvoiceNumber ? [`Референция / Reference: ${s.stripeInvoiceNumber}`] : []),
			...(s.reference ? [`Референция / Reference: ${s.reference}`] : []),
			...(s.refundReference
				? [`Референтен номер на възстановяването / Refund reference: ${s.refundReference}`]
				: []),
		],
		eshop: eshopBlock(s),
	};
}

/** The layout as plain text, one printed string per line: the golden-test form. */
export function layoutText(l: FacturaLayout): string {
	const pairs = (ps: LayoutPair[]) => ps.map((p) => `${p.label}: ${p.value}`);
	return [
		l.title,
		l.number,
		...pairs(l.dates),
		l.supplier.heading,
		...l.supplier.lines,
		l.recipient.heading,
		...l.recipient.lines,
		l.table.header.join(" | "),
		...l.table.rows.map((r) => r.join(" | ")),
		...pairs(l.totals),
		...(l.eur ? [...pairs(l.eur.totals), l.eur.rate] : []),
		...l.notes,
		...(l.eshop ? [...l.eshop.lines, l.eshop.qrCaption, `QR: ${l.eshop.qrPayload}`] : []),
	].join("\n");
}
