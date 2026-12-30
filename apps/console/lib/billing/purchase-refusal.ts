// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A purchase or trial the person asked for and cannot have right now, with the sentence that says
 * why (a purchase already in progress, a trial already used, a plan already live, an open setup).
 * It IS an `Error`, so every caller that treated these as errors still does; a caller that can show
 * the sentence in place (the "Start Pro" modal) tells it apart from an unexpected failure.
 */
export class PurchaseRefusedError extends Error {
	/** @param message the sentence shown to the person. */
	constructor(message: string) {
		super(message);
		this.name = "PurchaseRefusedError";
	}
}

/**
 * The EU VAT register (VIES) does not list the VAT number a payer gave. Its own class so a form can
 * put the sentence under the VAT-number field instead of matching the sentence's words.
 */
export class VatNumberRefusedError extends Error {
	/** @param message the sentence shown under the field. */
	constructor(message: string) {
		super(message);
		this.name = "VatNumberRefusedError";
	}
}
