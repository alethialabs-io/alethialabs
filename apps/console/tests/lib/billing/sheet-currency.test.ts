// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/sheet-currency.ts: the currency a purchase sheet prices its plan in. A Bulgarian consumer
// upgrading to Pro read "Pro $20 / seat / mo" on every step of the sheet — including the payment step,
// whose order summary said €18.00 + VAT = €21.60 — and was offered a USD/EUR toggle the server ignores
// for them (`pinnedSaleCurrency`, #8378).

import { describe, expect, it } from "vitest";
import { offersCurrencyChoice, sheetCurrency, showsConsumerPrice } from "@/lib/billing/sheet-currency";

const BG_CONSUMER = { capacity: "consumer", billingCountry: "BG" };
const DE_BUSINESS = { capacity: "organization", billingCountry: "DE" };
const US_CONSUMER = { capacity: "consumer", billingCountry: "US" };

describe("sheetCurrency", () => {
	it("before anything is known: the request's default, else USD", () => {
		expect(sheetCurrency({ intent: null, buyer: null, requestCurrency: "eur" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: null, requestCurrency: null })).toBe("usd");
	});

	it("an EU consumer, declared or still declaring, is priced in EUR whatever the request's default", () => {
		expect(sheetCurrency({ intent: null, buyer: BG_CONSUMER, requestCurrency: "usd" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: { capacity: "consumer", billingCountry: " bg " }, requestCurrency: null })).toBe("eur");
	});

	it("any other buyer keeps the request's default", () => {
		expect(sheetCurrency({ intent: null, buyer: DE_BUSINESS, requestCurrency: "usd" })).toBe("usd");
		expect(sheetCurrency({ intent: null, buyer: US_CONSUMER, requestCurrency: "usd" })).toBe("usd");
		expect(sheetCurrency({ intent: null, buyer: { capacity: undefined, billingCountry: "BG" }, requestCurrency: "usd" })).toBe("usd");
	});

	it("once the intent exists, its currency is the answer", () => {
		const intent = { currency: "usd" as const, currencyPinned: false };
		expect(sheetCurrency({ intent, buyer: BG_CONSUMER, requestCurrency: "eur" })).toBe("usd");
	});
});

describe("showsConsumerPrice", () => {
	it("shows the VAT-inclusive price to an EU consumer in EUR, and to a buyer who has not said otherwise", () => {
		expect(showsConsumerPrice(BG_CONSUMER, "eur")).toBe(true);
		expect(showsConsumerPrice(null, "eur")).toBe(true);
		expect(showsConsumerPrice({ capacity: "consumer", billingCountry: "" }, "eur")).toBe(true);
	});

	it("never in USD: no EU consumer is charged in it", () => {
		expect(showsConsumerPrice(null, "usd")).toBe(false);
		expect(showsConsumerPrice(BG_CONSUMER, "usd")).toBe(false);
	});

	it("not to a declared business, nor to a buyer outside the EU", () => {
		expect(showsConsumerPrice(DE_BUSINESS, "eur")).toBe(false);
		expect(showsConsumerPrice({ capacity: undefined, billingCountry: "US" }, "eur")).toBe(false);
	});
});

describe("offersCurrencyChoice", () => {
	it("not when the intent says the server pinned the currency", () => {
		expect(offersCurrencyChoice({ currency: "eur", currencyPinned: true }, BG_CONSUMER)).toBe(false);
	});

	it("when the intent says it did not — Stripe Tax off, or a business", () => {
		expect(offersCurrencyChoice({ currency: "eur", currencyPinned: false }, BG_CONSUMER)).toBe(true);
		expect(offersCurrencyChoice({ currency: "usd", currencyPinned: false }, DE_BUSINESS)).toBe(true);
	});

	it("before the intent, the declaration predicts it: not for an EU consumer", () => {
		expect(offersCurrencyChoice(null, BG_CONSUMER)).toBe(false);
		expect(offersCurrencyChoice(null, DE_BUSINESS)).toBe(true);
		expect(offersCurrencyChoice(null, null)).toBe(true);
	});
});
