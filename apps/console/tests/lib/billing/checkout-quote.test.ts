// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The order summary's figures (lib/billing/checkout-quote.ts): read off the finalised invoice the
// card confirms, VAT-exclusive — the net is the list price and the VAT is its own line.

import { describe, expect, it } from "vitest";
import { quoteFromInvoice, vatPercent } from "@/lib/billing/checkout-quote";

describe("quoteFromInvoice", () => {
	it("an EU consumer's Pro invoice: the list price, 20% BG VAT on top, and the total charged", () => {
		const quote = quoteFromInvoice({ total: 3480, total_excluding_tax: 2900, currency: "eur" }, "month");
		expect(quote).toEqual({
			net: { minor: 2900, currency: "eur" },
			tax: { minor: 580, currency: "eur" },
			total: { minor: 3480, currency: "eur" },
			renews: "month",
		});
		expect(quote && vatPercent(quote)).toBe(20);
	});

	it("a reverse-charge business: VAT 0, the total is the list price", () => {
		const quote = quoteFromInvoice({ total: 2900, total_excluding_tax: 2900, currency: "eur" }, "month");
		expect(quote?.tax.minor).toBe(0);
		expect(quote && vatPercent(quote)).toBe(0);
	});

	it("an invoice without `total_excluding_tax` has no tax on it", () => {
		const quote = quoteFromInvoice({ total: 1500, currency: "usd" }, null);
		expect(quote).toEqual({
			net: { minor: 1500, currency: "usd" },
			tax: { minor: 0, currency: "usd" },
			total: { minor: 1500, currency: "usd" },
			renews: null,
		});
	});

	it("an invoice without its totals gives no quote rather than a figure we do not have", () => {
		expect(quoteFromInvoice({ currency: "eur" }, "month")).toBeNull();
		expect(quoteFromInvoice({ total: 100 }, "month")).toBeNull();
		expect(quoteFromInvoice(null, "month")).toBeNull();
	});
});

describe("vatPercent", () => {
	it("has nothing to divide by on a zero net", () => {
		const quote = quoteFromInvoice({ total: 0, total_excluding_tax: 0, currency: "eur" }, null);
		expect(quote && vatPercent(quote)).toBeNull();
	});
});
