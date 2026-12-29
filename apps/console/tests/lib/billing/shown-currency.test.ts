// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/shown-currency.ts: the currency the pricing page showed is the one Checkout charges,
// once it is checked against the live prices; a declared EU consumer's EUR pin is explained before payment.

import { describe, expect, it } from "vitest";
import {
	currencyChangeNote,
	priceQuotes,
	startTrialPath,
	validatedShownCurrency,
} from "@/lib/billing/shown-currency";

const USD_WITH_EUR = { currency: "usd", currency_options: { usd: {}, eur: { unit_amount: 1800 } } };
const USD_ONLY = { currency: "usd", currency_options: null };

describe("validatedShownCurrency", () => {
	it("accepts a sold currency every billed price quotes, in any case", () => {
		expect(validatedShownCurrency("EUR", [USD_WITH_EUR])).toBe("eur");
		expect(validatedShownCurrency(" usd ", [USD_WITH_EUR, USD_ONLY])).toBe("usd");
	});

	it("refuses a currency one of the billed prices cannot bill in", () => {
		expect(validatedShownCurrency("eur", [USD_WITH_EUR, USD_ONLY])).toBeNull();
		expect(priceQuotes(USD_ONLY, "eur")).toBe(false);
	});

	it("refuses absent, unsupported or unchecked input", () => {
		expect(validatedShownCurrency(undefined, [USD_WITH_EUR])).toBeNull();
		expect(validatedShownCurrency("gbp", [USD_WITH_EUR])).toBeNull();
		expect(validatedShownCurrency("eur", [])).toBeNull();
	});
});

describe("currencyChangeNote", () => {
	it("says nothing when the charged currency is the shown one, or nothing was shown", () => {
		expect(currencyChangeNote("usd", "usd")).toBeNull();
		expect(currencyChangeNote(null, "eur")).toBeNull();
	});

	it("tells a buyer shown dollars and billed in euros (a billing country billed in EUR), in plain words", () => {
		const note = currencyChangeNote("usd", "eur");
		expect(note).toMatch(/US dollars/);
		expect(note).toMatch(/Customers in your billing country are billed in euros\./);
		// Stripe's custom_text message limit.
		expect(note?.length ?? 0).toBeLessThanOrEqual(1200);
	});

	it("tells a buyer shown euros and billed in dollars (a billing country billed in USD)", () => {
		expect(currencyChangeNote("eur", "usd")).toMatch(/Customers in your billing country are billed in US dollars\./);
	});
});

describe("startTrialPath", () => {
	it("keeps the shown currency on the way back to /start", () => {
		expect(startTrialPath("eur")).toBe("/start?plan=pro&trial=1&currency=eur");
		expect(startTrialPath(null)).toBe("/start?plan=pro&trial=1");
	});
});
