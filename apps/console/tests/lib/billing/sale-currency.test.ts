// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/sale-currency.ts: the currency an organization is sold to and billed in. Founder ruling
// 2026-12-29: "EUR in the EU, USD everywhere else" — decided from the declared billing country, with
// the request's country only before one is declared, and a live subscription's currency kept.

import { EU_MEMBER_STATES } from "@repo/legal/commerce";
import { EUR_BILLING_COUNTRIES } from "@repo/plan-catalog";
import { describe, expect, it } from "vitest";
import { isDeclaredCountry, saleCurrency } from "@/lib/billing/sale-currency";

const EEA_NON_EU = ["IS", "LI", "NO"] as const;
/** Outside the EU, on the euro under an agreement with it (founder ruling 2026-12-29). */
const EURO_MICROSTATES = ["AD", "MC", "SM", "VA"] as const;

describe("saleCurrency — from the declared billing country", () => {
	it.each([...EU_MEMBER_STATES])("EU member state %s → EUR, whatever the request's country", (cc) => {
		expect(saleCurrency({ billingCountry: cc, requestCurrency: "usd" })).toBe("eur");
		expect(saleCurrency({ billingCountry: ` ${cc.toLowerCase()} `, requestCurrency: "usd" })).toBe("eur");
	});

	it.each(EEA_NON_EU)("EEA member %s → EUR", (cc) => {
		expect(saleCurrency({ billingCountry: cc, requestCurrency: "usd" })).toBe("eur");
	});

	it.each(EURO_MICROSTATES)("euro microstate %s → EUR, whatever the request's country", (cc) => {
		expect(saleCurrency({ billingCountry: cc, requestCurrency: "usd" })).toBe("eur");
		expect(saleCurrency({ billingCountry: ` ${cc.toLowerCase()} `, requestCurrency: "usd" })).toBe("eur");
	});

	// Montenegro and Kosovo use the euro without an agreement with the EU: not on the list, so USD.
	it.each(["GB", "CH", "US", "CA", "TR", "RS", "UA", "AU", "ME", "XK"])("%s (not a EUR billing country) → USD, whatever the request's country", (cc) => {
		expect(saleCurrency({ billingCountry: cc, requestCurrency: "eur" })).toBe("usd");
	});

	it("the EUR list is exactly the EU's 27 member states, the three other EEA states and the four microstates", () => {
		expect(EU_MEMBER_STATES).toHaveLength(27);
		expect([...EUR_BILLING_COUNTRIES].sort()).toEqual([...EU_MEMBER_STATES, ...EEA_NON_EU, ...EURO_MICROSTATES].sort());
	});
});

describe("saleCurrency — before a country is declared", () => {
	it.each([null, undefined, "", "   ", "D", "DEU", "1A"])("unknown country %j → the request's currency", (cc) => {
		expect(saleCurrency({ billingCountry: cc, requestCurrency: "eur" })).toBe("eur");
		expect(saleCurrency({ billingCountry: cc, requestCurrency: "usd" })).toBe("usd");
	});

	it("an unrecognised two-letter code is a declared non-EU country → USD", () => {
		expect(saleCurrency({ billingCountry: "XX", requestCurrency: "eur" })).toBe("usd");
	});
});

describe("saleCurrency — a live subscription keeps its currency", () => {
	it("the locked currency wins over the declared country", () => {
		expect(saleCurrency({ locked: "usd", billingCountry: "DE", requestCurrency: "eur" })).toBe("usd");
		expect(saleCurrency({ locked: "eur", billingCountry: "US", requestCurrency: "usd" })).toBe("eur");
	});

	it("no lock falls through to the country", () => {
		expect(saleCurrency({ locked: null, billingCountry: "FR", requestCurrency: "usd" })).toBe("eur");
	});
});

describe("isDeclaredCountry", () => {
	it("is two letters once trimmed", () => {
		expect(isDeclaredCountry(" bg ")).toBe(true);
		expect(isDeclaredCountry("BGR")).toBe(false);
		expect(isDeclaredCountry("")).toBe(false);
		expect(isDeclaredCountry(null)).toBe(false);
	});
});
