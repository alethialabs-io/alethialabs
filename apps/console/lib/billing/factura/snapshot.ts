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
// A REGISTERED supplier's document (`SnapshotInputs.registered`, from 2026-12-01: registration.ts)
// differs in exactly these fields: the supplier block prints the VAT number; every line carries its
// Н-18 tax group, rate and VAT, the lines' VAT adding up to the tax Stripe charged; VAT is that tax
// and the total Stripe's total; the ground is the treatment's (null when VAT is charged); and, for a
// card payment, the чл. 52о block (eshop.ts). Without `registered` the snapshot is byte-for-byte what
// it was, so every earlier фактура still re-renders to its recorded SHA-256.

import { LEGAL_ENTITY } from "@repo/legal/entity";
import { type EurRate, toEurMinor } from "@/lib/billing/ecb-rate";
import type { FacturaEshopDocument, FacturaLine, FacturaParty, FacturaSnapshot } from "@/types/jsonb.types";
import type { FacturaSource, FacturaSourceLine } from "./checks";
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
