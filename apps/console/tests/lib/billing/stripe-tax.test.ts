// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/stripe-tax.ts: the tax params every Stripe-direct sale sends, per buyer cell. Stripe Tax
// computes the amounts; these pin what the console hands it, and that nothing is sent while
// STRIPE_TAX_ENABLED is off.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TAX_BEHAVIOR_BY_CURRENCY } from "@/lib/billing/stripe-tax-behavior";
import {
	checkoutCurrencyParams,
	checkoutMayCollectTaxId,
	checkoutTaxParams,
	creditPackLineTaxParams,
	hasStripeTaxLocation,
	invoiceTaxParams,
	pinnedSaleCurrency,
	subscriptionTaxParams,
	trialTaxParams,
} from "@/lib/billing/stripe-tax";

const ORIGINAL = process.env.STRIPE_TAX_ENABLED;

afterEach(() => {
	if (ORIGINAL === undefined) delete process.env.STRIPE_TAX_ENABLED;
	else process.env.STRIPE_TAX_ENABLED = ORIGINAL;
});

/** The buyer cells of a direct sale, with the country each is declared in and whether it is in the EU. */
const CELLS = [
	{ cell: "BG consumer", country: "BG", eu: true },
	{ cell: "EU consumer (FR)", country: "FR", eu: true },
	{ cell: "EU business, reverse charge (DE)", country: "DE", eu: true },
	{ cell: "BG business", country: "BG", eu: true },
	{ cell: "non-EU business (US)", country: "US", eu: false },
	{ cell: "non-EU business (CH)", country: "CH", eu: false },
] as const;

describe("with Stripe Tax on", () => {
	beforeEach(() => {
		process.env.STRIPE_TAX_ENABLED = "true";
	});

	for (const { cell, country, eu } of CELLS) {
		it(`${cell}: Checkout computes tax on a required address; the tax-ID field is ${eu ? "off" : "on"}`, () => {
			expect(checkoutTaxParams(country)).toEqual({
				automatic_tax: { enabled: true },
				billing_address_collection: "required",
				tax_id_collection: { enabled: !eu },
				customer_update: { name: "auto", address: "auto" },
			});
		});

		it(`${cell}: a credit-pack line is ${eu ? "VAT-inclusive" : "tax-exclusive"}`, () => {
			expect(creditPackLineTaxParams(country)).toEqual({ tax_behavior: eu ? "inclusive" : "exclusive" });
		});
	}

	it("subscriptions and one-off invoices carry automatic tax", () => {
		expect(subscriptionTaxParams()).toEqual({ automatic_tax: { enabled: true } });
		expect(invoiceTaxParams()).toEqual({ automatic_tax: { enabled: true } });
	});

	it("an undeclared or malformed country fails closed: no tax-ID field, and an EU buyer's inclusive line is not assumed", () => {
		for (const country of [null, undefined, "", "  ", "Germany", "E"]) {
			expect(checkoutTaxParams(country).tax_id_collection).toEqual({ enabled: false });
			expect(creditPackLineTaxParams(country)).toEqual({ tax_behavior: "exclusive" });
		}
	});

	it("reads the country case- and space-insensitively", () => {
		expect(checkoutMayCollectTaxId(" us ")).toBe(true);
		expect(checkoutMayCollectTaxId("de")).toBe(false);
		expect(creditPackLineTaxParams(" bg ")).toEqual({ tax_behavior: "inclusive" });
	});
});

describe("with Stripe Tax off", () => {
	beforeEach(() => {
		delete process.env.STRIPE_TAX_ENABLED;
	});

	it("sends nothing tax-related, for any buyer", () => {
		for (const { country } of CELLS) {
			expect(checkoutTaxParams(country)).toEqual({});
			expect(creditPackLineTaxParams(country)).toEqual({});
		}
		expect(subscriptionTaxParams()).toEqual({});
		expect(invoiceTaxParams()).toEqual({});
	});

	it("only the literal string 'true' turns it on", () => {
		process.env.STRIPE_TAX_ENABLED = "1";
		expect(subscriptionTaxParams()).toEqual({});
	});
});

describe("TAX_BEHAVIOR_BY_CURRENCY", () => {
	it("is EUR inclusive (EU consumers see their total) and USD exclusive", () => {
		expect(TAX_BEHAVIOR_BY_CURRENCY).toEqual({ usd: "exclusive", eur: "inclusive" });
	});
});

describe("pinnedSaleCurrency / checkoutCurrencyParams — an EU consumer pays the tax-inclusive EUR price", () => {
	const BUYERS = [
		{ buyer: { capacity: "consumer", billingCountry: "BG" }, pinned: true },
		{ buyer: { capacity: "consumer", billingCountry: " fr " }, pinned: true },
		{ buyer: { capacity: "organization", billingCountry: "DE" }, pinned: false },
		{ buyer: { capacity: "organization", billingCountry: "BG" }, pinned: false },
		{ buyer: { capacity: "organization", billingCountry: "US" }, pinned: false },
		{ buyer: { capacity: "consumer", billingCountry: "CH" }, pinned: false },
		{ buyer: { capacity: null, billingCountry: "BG" }, pinned: false },
		{ buyer: { capacity: "consumer", billingCountry: null }, pinned: false },
	] as const;

	it.each(BUYERS)("tax on: $buyer.capacity in $buyer.billingCountry → pinned=$pinned", ({ buyer, pinned }) => {
		process.env.STRIPE_TAX_ENABLED = "true";
		expect(pinnedSaleCurrency(buyer, "usd")).toBe(pinned ? "eur" : "usd");
		expect(pinnedSaleCurrency(buyer, "eur")).toBe("eur");
		expect(checkoutCurrencyParams(buyer)).toEqual(pinned ? { currency: "eur" } : {});
	});

	it("pins nothing while Stripe Tax is off (no tax in either currency)", () => {
		delete process.env.STRIPE_TAX_ENABLED;
		for (const { buyer } of BUYERS) {
			expect(pinnedSaleCurrency(buyer, "usd")).toBe("usd");
			expect(checkoutCurrencyParams(buyer)).toEqual({});
		}
	});
});

describe("hasStripeTaxLocation / trialTaxParams — the trial converts into a taxed invoice", () => {
	it.each([
		[{ country: "BG" }, true],
		[{ country: "de" }, true],
		[{ country: "CH" }, true],
		[{ country: "US" }, false],
		[{ country: "US", postal_code: "94105" }, true],
		[{ country: "CA", postal_code: " " }, false],
		[{ country: "" }, false],
		[null, false],
	])("%j → %s", (address, placed) => {
		expect(hasStripeTaxLocation(address)).toBe(placed);
		process.env.STRIPE_TAX_ENABLED = "true";
		expect(trialTaxParams(address)).toEqual(placed ? { automatic_tax: { enabled: true } } : {});
		delete process.env.STRIPE_TAX_ENABLED;
		expect(trialTaxParams(address)).toEqual({});
	});
});
