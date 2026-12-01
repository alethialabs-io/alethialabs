// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The snapshot of a credit note (кредитно известие, Art. 115 ЗДДС), as a pure function (#7369).
// It lives apart from the issuer (credit-note.ts) so that code with no server around it — the
// accountant export's `--demo` fixtures (lib/billing/nra/demo.ts, #7457), run under plain tsx — can
// build a credit note exactly as the issuer does without importing the database, storage and alert
// modules the issuer needs. What is printed and why is described in credit-note.ts.

import type { FacturaLine, FacturaSnapshot } from "@/types/jsonb.types";
import { vatAmountMinor } from "./vat-treatment";

/** The document name of a credit note (Art. 115 ЗДДС). */
export const CREDIT_NOTE_DOCUMENT_NAME = "КРЕДИТНО ИЗВЕСТИЕ";

/**
 * The ground of a credit note for a FULL refund: the supply is cancelled. ЗДДС чл. 115, ал. 1 and 3
 * name the two causes of a credit note, "изменение на данъчната основа" and "разваляне на доставка";
 * returning the whole payment is the second (research: stripe-direct-open-questions-2026-12.md §12).
 */
export const CREDIT_NOTE_REASON_FULL =
	"Разваляне на доставката (чл. 115, ал. 1 и 3 ЗДДС) — пълно възстановяване на плащането / " +
	"Cancellation of the supply (Art. 115(1) and (3) Bulgarian VAT Act) — full refund of the payment";

/** The ground of a credit note for a PARTIAL refund: the taxable amount is reduced (чл. 115, ал. 1 и 3). */
export const CREDIT_NOTE_REASON_PARTIAL =
	"Намаление на данъчната основа (чл. 115, ал. 1 и 3 ЗДДС) — частично възстановяване на плащането / " +
	"Reduction of the taxable amount (Art. 115(1) and (3) Bulgarian VAT Act) — partial refund of the payment";

/** What the snapshot of a credit note needs beyond the original and the refund. */
export interface CreditNoteInputs {
	/** The ten-digit number taken from the series. */
	number: string;
	/** YYYY-MM-DD. */
	issueDate: string;
	/** YYYY-MM-DD: the day of the refund (for a manual credit note: of the change to the tax base). */
	chargeableDate: string;
	/**
	 * The ground for issuing the credit note, printed as required by ЗДДС чл. 115, ал. 4, т. 2
	 * ("основанието за издаване на известието"). A Stripe credit note leaves it out and prints the
	 * refund's ground (`CREDIT_NOTE_REASON_FULL` / `CREDIT_NOTE_REASON_PARTIAL`); a manual one
	 * (manual.ts) passes the operator's.
	 */
	reason?: string;
	/**
	 * The VAT of a partial credit, when the caller split it out of a gross refund
	 * (`buildRefundCreditNoteSnapshot`); otherwise the original's rate is charged on `creditMinor`.
	 */
	vatMinor?: number;
	/** The Stripe refund the credit note records, printed on a registered supplier's credit note. */
	refundReference?: string | null;
}

/** A line with its amounts (and its VAT, when it carries one) negated, for a full refund. */
function negated(l: FacturaLine): FacturaLine {
	const out = { ...l, unitAmountMinor: -l.unitAmountMinor, amountMinor: -l.amountMinor };
	return l.vatMinor === undefined ? out : { ...out, vatMinor: negate(l.vatMinor) };
}

/** The EUR equivalent of `amountMinor` at a recorded rate, rounded half away from zero. */
function eurAt(amountMinor: number, rate: string): number {
	return Math.round(amountMinor * Number(rate));
}

/** `-n`, without the negative zero a strict equality in a test or a JSON round-trip would trip on. */
function negate(n: number): number {
	return n === 0 ? 0 : -n;
}

/** The single line of a partial credit note against `original`, with its VAT when the original's lines carry it. */
function partialLine(original: FacturaSnapshot, creditMinor: number, vatMinor: number): FacturaLine {
	const base = partialBaseLine(original, creditMinor);
	const first = original.lines[0];
	if (!first?.taxGroup) return base;
	return { ...base, taxGroup: first.taxGroup, vatRatePercent: first.vatRatePercent ?? 0, vatMinor: negate(vatMinor) };
}

/** The single line of a partial credit note against `original`, without VAT. */
function partialBaseLine(original: FacturaSnapshot, creditMinor: number): FacturaLine {
	const description =
		original.source === "manual"
			? `Намаление на данъчната основа по фактура № ${original.number} / Reduction of the taxable amount of invoice No. ${original.number}`
			: `Възстановена сума по фактура № ${original.number} / Refund against invoice No. ${original.number}`;
	return {
		description,
		quantity: 1,
		unitAmountMinor: -creditMinor,
		amountMinor: -creditMinor,
		periodStart: null,
		periodEnd: null,
	};
}

/**
 * The snapshot of the credit note reducing the TAXABLE AMOUNT of the фактура `original` by
 * `creditMinor`. Pure: the same inputs always give the same snapshot, so its PDF is reproducible.
 *
 * VAT follows the original: a full credit negates its VAT exactly, a partial one charges the
 * original's rate on the credited amount. A Stripe фактура carries no VAT (Art. 113(9)), so for it
 * the taxable amount IS the refunded total and nothing below changes what a Stripe credit note was.
 * The VAT treatment, rate and reference are carried over from the original when it has them.
 */
export function buildCreditNoteSnapshot(
	original: FacturaSnapshot,
	creditMinor: number,
	input: CreditNoteInputs,
): FacturaSnapshot {
	const full = creditMinor === original.taxBaseMinor;
	const rate = original.vatRatePercent ?? 0;
	const vatMinor = full ? original.vatMinor : (input.vatMinor ?? vatAmountMinor(creditMinor, rate));
	const lines: FacturaLine[] = full ? original.lines.map(negated) : [partialLine(original, creditMinor, vatMinor)];
	const eur = original.eurEquivalent;
	return {
		version: 1,
		documentName: CREDIT_NOTE_DOCUMENT_NAME,
		number: input.number,
		issueDate: input.issueDate,
		chargeableDate: input.chargeableDate,
		supplier: original.supplier,
		recipient: original.recipient,
		lines,
		currency: original.currency,
		taxBaseMinor: -creditMinor,
		vatMinor: negate(vatMinor),
		totalMinor: -(creditMinor + vatMinor),
		noVatGround: original.noVatGround,
		eurEquivalent: eur
			? {
					taxBaseEurMinor: full ? -eur.taxBaseEurMinor : -eurAt(creditMinor, eur.rate),
					vatEurMinor: negate(full ? eur.vatEurMinor : eurAt(vatMinor, eur.rate)),
					rate: eur.rate,
					rateDate: eur.rateDate,
					source: eur.source,
				}
			: null,
		original: { number: original.number, issueDate: original.issueDate },
		reason: input.reason ?? (full ? CREDIT_NOTE_REASON_FULL : CREDIT_NOTE_REASON_PARTIAL),
		stripeInvoiceNumber: original.stripeInvoiceNumber,
		...(original.source ? { source: original.source } : {}),
		...(original.vatTreatment ? { vatTreatment: original.vatTreatment } : {}),
		...(original.vatRatePercent ? { vatRatePercent: original.vatRatePercent } : {}),
		...(original.reference ? { reference: original.reference } : {}),
		...(input.refundReference ? { refundReference: input.refundReference } : {}),
	};
}

/**
 * Splits a GROSS refund into the taxable amount it reduces and its VAT, at `ratePercent`: the VAT is
 * the gross's tax fraction, rate / (100 + rate), rounded half away from zero, and the taxable amount
 * the rest, so the two always add up to exactly what was refunded.
 */
export function splitGross(grossMinor: number, ratePercent: number): { baseMinor: number; vatMinor: number } {
	if (!ratePercent) return { baseMinor: grossMinor, vatMinor: 0 };
	const vatMinor = Math.round((grossMinor * ratePercent) / (100 + ratePercent));
	return { baseMinor: grossMinor - vatMinor, vatMinor };
}

/**
 * The snapshot of the credit note for a Stripe refund of `refundMinor` (what Stripe returned to the
 * card: VAT included) against the фактура `original`. A refund of the whole total is a full credit,
 * which negates the original exactly; a partial one is split into taxable amount and VAT
 * (`splitGross`) at the original's rate. For a document without VAT (Art. 113(9), reverse charge,
 * outside scope) the refund IS the taxable amount, exactly as a Stripe credit note always was.
 */
export function buildRefundCreditNoteSnapshot(
	original: FacturaSnapshot,
	refundMinor: number,
	input: Omit<CreditNoteInputs, "vatMinor">,
): FacturaSnapshot {
	if (refundMinor === original.totalMinor) return buildCreditNoteSnapshot(original, original.taxBaseMinor, input);
	const { baseMinor, vatMinor } = splitGross(refundMinor, original.vatMinor ? (original.vatRatePercent ?? 0) : 0);
	return buildCreditNoteSnapshot(original, baseMinor, { ...input, vatMinor });
}
