// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The inline checkout's order summary (lib/billing/paddle-checkout-summary.ts) is Paddle's arithmetic,
// read from a checkout event's `data`: major-unit numbers become minor-unit Money, and a shape that does
// not match is null — never a guessed figure. The fixture follows the `checkout.updated` example on
// developer.paddle.com/paddle-js/events/checkout-updated.

import { describe, expect, it } from "vitest";
import { paddleOrderSummary } from "@/lib/billing/paddle-checkout-summary";

const updated = {
	id: "che_01",
	transaction_id: "txn_01",
	status: "draft",
	currency_code: "EUR",
	items: [
		{
			price_id: "pri_01",
			price_name: "Pro (monthly)",
			product: { id: "pro_01", name: "Alethia Pro", description: null, image_url: null },
			billing_cycle: { interval: "month", frequency: 1 },
			trial_period: null,
			quantity: 3,
			totals: { subtotal: 87, tax: 17.4, total: 104.4, discount: 0, credit: 0, balance: 104.4 },
		},
	],
	totals: { subtotal: 87, tax: 17.4, total: 104.4, discount: 0, credit: 0, balance: 104.4 },
	recurring_totals: { subtotal: 87, tax: 17.4, total: 104.4, discount: 0 },
	settings: { display_mode: "inline", theme: "dark", variant: "one-page" },
};

describe("paddleOrderSummary", () => {
	it("reads lines, net, tax, due today and the renewal in minor units", () => {
		const s = paddleOrderSummary(updated);
		expect(s).not.toBeNull();
		expect(s?.lines).toEqual([
			{ name: "Alethia Pro", quantity: 3, subtotal: { minor: 8700, currency: "EUR" }, interval: "month", trial: null },
		]);
		expect(s?.subtotal).toEqual({ minor: 8700, currency: "EUR" });
		expect(s?.tax).toEqual({ minor: 1740, currency: "EUR" });
		expect(s?.total).toEqual({ minor: 10440, currency: "EUR" });
		expect(s?.recurringTotal).toEqual({ minor: 10440, currency: "EUR" });
		expect(s?.discount).toBeNull();
	});

	it("names a trial and a zero due today", () => {
		const s = paddleOrderSummary({
			...updated,
			items: [{ ...updated.items[0], trial_period: { interval: "day", frequency: 14 } }],
			totals: { subtotal: 0, tax: 0, total: 0 },
		});
		expect(s?.lines[0]?.trial).toBe("14 days");
		expect(s?.total.minor).toBe(0);
	});

	it("does not multiply a zero-decimal currency by 100", () => {
		const s = paddleOrderSummary({ ...updated, currency_code: "JPY", totals: { subtotal: 4400, tax: 440, total: 4840 } });
		expect(s?.total).toEqual({ minor: 4840, currency: "JPY" });
	});

	it("falls back to the price name when the product is absent", () => {
		const bare = { price_name: "Pro (monthly)", quantity: 1, totals: { subtotal: 29, tax: 0, total: 29 } };
		const s = paddleOrderSummary({ ...updated, items: [bare] });
		expect(s?.lines[0]?.name).toBe("Pro (monthly)");
	});

	it("is null for anything that is not a checkout's data", () => {
		expect(paddleOrderSummary(undefined)).toBeNull();
		expect(paddleOrderSummary({ type: "error", code: "x" })).toBeNull();
		expect(paddleOrderSummary({ ...updated, totals: { subtotal: "87", tax: 0, total: 0 } })).toBeNull();
	});
});
