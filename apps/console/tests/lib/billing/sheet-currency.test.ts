// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/sheet-currency.ts: the currency a purchase sheet prices its plan in. The server decides
// it from the declared billing country (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere — founder ruling 2026-12-29);
// the sheet predicts the same answer, so the summary is in the currency the buyer is charged in, and
// there is no toggle.

import { describe, expect, it } from "vitest";
import { sheetCurrency, showsConsumerPrice } from "@/lib/billing/sheet-currency";

const BG_CONSUMER = { capacity: "consumer", billingCountry: "BG" };
const DE_BUSINESS = { capacity: "organization", billingCountry: "DE" };
const US_CONSUMER = { capacity: "consumer", billingCountry: "US" };

describe("sheetCurrency", () => {
	it("before anything is known: the server's answer for the org, else USD", () => {
		expect(sheetCurrency({ intent: null, buyer: null, requestCurrency: "eur" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: null, requestCurrency: null })).toBe("usd");
	});

	it("a declared or typed EUR billing country is priced in EUR, consumer or business", () => {
		expect(sheetCurrency({ intent: null, buyer: BG_CONSUMER, requestCurrency: "usd" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: DE_BUSINESS, requestCurrency: "usd" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: { capacity: undefined, billingCountry: " no " }, requestCurrency: null })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: { capacity: "organization", billingCountry: "MC" }, requestCurrency: "usd" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: { capacity: "consumer", billingCountry: "ad" }, requestCurrency: "usd" })).toBe("eur");
	});

	// The currency list is wider than the EU: a consumer in a euro microstate is priced in euros, but is
	// not an EU consumer, so no VAT-inclusive consumer price is shown beside the plan.
	it.each(["AD", "MC", "SM", "VA"])("a consumer in %s is priced in EUR with no EU consumer price", (cc) => {
		const buyer = { capacity: "consumer", billingCountry: cc };
		expect(sheetCurrency({ intent: null, buyer, requestCurrency: "usd" })).toBe("eur");
		expect(showsConsumerPrice(buyer, "eur")).toBe(false);
	});

	it("a declared country billed in USD is priced in USD, whatever the request's country", () => {
		expect(sheetCurrency({ intent: null, buyer: US_CONSUMER, requestCurrency: "eur" })).toBe("usd");
		expect(sheetCurrency({ intent: null, buyer: { capacity: "organization", billingCountry: "CH" }, requestCurrency: "eur" })).toBe("usd");
		expect(sheetCurrency({ intent: null, buyer: { capacity: "organization", billingCountry: "GB" }, requestCurrency: "eur" })).toBe("usd");
	});

	it("an empty or partial country keeps the server's answer", () => {
		expect(sheetCurrency({ intent: null, buyer: { capacity: "consumer", billingCountry: "" }, requestCurrency: "eur" })).toBe("eur");
		expect(sheetCurrency({ intent: null, buyer: { capacity: "consumer", billingCountry: "D" }, requestCurrency: "usd" })).toBe("usd");
	});

	it("a live subscription's currency (locked) is kept whatever country is typed", () => {
		expect(
			sheetCurrency({ intent: null, buyer: DE_BUSINESS, requestCurrency: "usd", requestCurrencyLocked: true }),
		).toBe("usd");
	});

	it("once the intent exists, its currency is the answer", () => {
		expect(sheetCurrency({ intent: { currency: "usd" }, buyer: BG_CONSUMER, requestCurrency: "eur" })).toBe("usd");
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
