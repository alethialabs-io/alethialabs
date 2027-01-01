// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan card's unit price is what the SUBSCRIPTION bills, in the currency it bills in (2026-12-01:
// a Paddle Pro bought in euros — €15.00 net — showed "$20.00/seat", the price list's base figure).
// Pinned for both providers and both currencies.

import { money } from "@repo/format";
import { describe, expect, it } from "vitest";
import {
	listedAmountIn,
	type PaddlePlanTransactionView,
	paddleSubscriptionUnitAmount,
	saleSeatQuote,
	type StripeSubscriptionPriceView,
	stripeSubscriptionUnitAmount,
	taxExcludedNote,
} from "@/lib/billing/subscription-price";

/** A USD-based Stripe price with a EUR currency option, on a subscription billing in `currency`. */
function stripeSub(currency: string, eurOption: number | null = 1500): StripeSubscriptionPriceView {
	return {
		currency,
		items: {
			data: [
				{
					price: {
						unit_amount: 50,
						currency: "usd",
						currency_options: {},
						recurring: { usage_type: "metered" },
					},
				},
				{
					price: {
						unit_amount: 2000,
						currency: "usd",
						currency_options: eurOption === null ? {} : { eur: { unit_amount: eurOption } },
						recurring: { usage_type: "licensed" },
					},
				},
			],
		},
	};
}

/** The Pro price list as Paddle's preview overlays it: $20 base, €15 for the eurozone. */
const PRO_LIST = { amounts: { usd: money(2000, "usd"), eur: money(1500, "eur") }, currency: "usd" as const };

/** A mirrored Paddle transaction. */
function txn(over: Partial<PaddlePlanTransactionView> = {}): PaddlePlanTransactionView {
	return { currency: "EUR", subtotalMinor: 1500, origin: "web", status: "completed", ...over };
}

describe("stripeSubscriptionUnitAmount", () => {
	it("a USD subscription bills the price's own unit amount", () => {
		expect(stripeSubscriptionUnitAmount(stripeSub("usd"))).toEqual(money(2000, "usd"));
	});

	it("a EUR subscription on a USD-based price bills its EUR currency option — not $20", () => {
		expect(stripeSubscriptionUnitAmount(stripeSub("eur"))).toEqual(money(1500, "eur"));
	});

	it("a billed currency the price does not quote is unknown, never the base figure relabelled", () => {
		expect(stripeSubscriptionUnitAmount(stripeSub("eur", null))).toBeNull();
	});
});

describe("paddleSubscriptionUnitAmount", () => {
	it("a EUR subscription is the list's EUR figure (€15), not its USD base", () => {
		expect(paddleSubscriptionUnitAmount([txn()], PRO_LIST, 1)).toEqual(money(1500, "eur"));
	});

	it("a USD subscription is the list's USD figure", () => {
		expect(paddleSubscriptionUnitAmount([txn({ currency: "USD", subtotalMinor: 2000 })], PRO_LIST, 1)).toEqual(
			money(2000, "usd"),
		);
	});

	it("a trial's zero-subtotal checkout still names the currency", () => {
		expect(paddleSubscriptionUnitAmount([txn({ subtotalMinor: 0, status: "paid" })], PRO_LIST, 1)).toEqual(
			money(1500, "eur"),
		);
	});

	it("with no list figure in that currency, the newest full-period charge divided by the seats", () => {
		const noEur = { amounts: { usd: money(2000, "usd") } };
		const rows = [
			txn({ origin: "subscription_charge", subtotalMinor: 777 }),
			txn({ origin: "subscription_recurring", subtotalMinor: 4500 }),
		];
		expect(paddleSubscriptionUnitAmount(rows, noEur, 3)).toEqual(money(1500, "eur"));
		// An amount that does not divide by the seats is not a price we can name.
		expect(paddleSubscriptionUnitAmount([txn({ subtotalMinor: 4501 })], noEur, 3)).toBeNull();
		expect(paddleSubscriptionUnitAmount([txn({ origin: "subscription_update" })], noEur, 1)).toBeNull();
	});

	it("no mirrored transaction yet leaves the caller's answer in place", () => {
		expect(paddleSubscriptionUnitAmount([], PRO_LIST, 1)).toBeUndefined();
	});
});

describe("listedAmountIn", () => {
	it("reads the billed currency, else the base when none is known", () => {
		expect(listedAmountIn(PRO_LIST, "EUR")).toEqual(money(1500, "eur"));
		expect(listedAmountIn(PRO_LIST, null)).toEqual(money(2000, "usd"));
		expect(listedAmountIn(PRO_LIST, "gbp")).toBeNull();
	});
});

describe("taxExcludedNote", () => {
	it("names VAT for a euro figure and tax otherwise", () => {
		expect(taxExcludedNote("EUR")).toBe("excl. VAT");
		expect(taxExcludedNote("usd")).toBe("excl. tax");
	});
});

describe("saleSeatQuote: what a purchase would charge per seat, in the charge's currency", () => {
	const usdOnly = {
		// `getPlanPrice` on a USD-only Price: the euro figure is the catalogue's, and there is no quote.
		amounts: { usd: money(2000, "usd"), eur: money(1800, "eur") },
		priceQuote: null,
	};

	it("quotes nothing in euros when Stripe sells and its Price bills only dollars", () => {
		expect(saleSeatQuote(usdOnly, "pro", "eur", true)).toBeNull();
	});

	it("quotes Stripe's figure and its quote when the Price bills the currency", () => {
		const live = { amounts: { usd: money(2000, "usd"), eur: money(1900, "eur") }, priceQuote: "q1" };
		expect(saleSeatQuote(live, "pro", "eur", true)).toEqual({ amount: money(1900, "eur"), priceQuote: "q1" });
	});

	it("quotes the catalogue, with no quote, only where Stripe does not sell", () => {
		expect(saleSeatQuote(usdOnly, "pro", "eur", false)).toEqual({ amount: money(1800, "eur"), priceQuote: null });
	});

	it("quotes nothing for a plan with no list price", () => {
		expect(saleSeatQuote({ amounts: {}, priceQuote: null }, "enterprise", "usd", false)).toBeNull();
	});
});

