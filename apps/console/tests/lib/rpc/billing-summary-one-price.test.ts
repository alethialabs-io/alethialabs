// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ONE PRICE (page look 31 Dec): the Start Pro modal quoted €18.00 a seat while the plan card showed
// $20.00. Both now read the same two functions — the currency the org is sold in
// (`displaySaleCurrency`) and the sale price in it (`saleSeatPrice`: Stripe's price for the sell-now
// key where it quotes that currency, else the catalog's). This is the card's half; the modal's twin
// is in tests/actions/start-pro.test.ts. Both pin the same figures, so a surface that reads another
// source — the catalog alone, or the price list's base currency — fails one of the two.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { live, billingRow } = vi.hoisted(() => ({
	live: {
		amounts: {} as Record<string, { minor: number; currency: string }>,
		currency: "usd" as const,
		interval: "month",
		label: "$25 / seat / mo",
		priceQuote: "price_pro_now+price_meter_now",
	},
	// A card-less trial: Pro with no subscription to read a currency or a price from.
	billingRow: {
		organizationId: "org-1",
		plan: "pro" as const,
		status: "trialing" as const,
		billingProvider: null,
		billingCountry: "DE",
		stripeCustomerId: null,
		stripeSubscriptionId: null,
		paddleSubscriptionId: null,
		stripeSubscriptionEventAt: null,
		seats: null,
		currentPeriodStart: null,
		currentPeriodEnd: new Date("2099-01-01T00:00:00Z"),
	},
}));

vi.mock("@/lib/authz/guard", () => ({
	currentActor: async () => ({ userId: "user-1", orgId: "org-1" }),
	authorizeQuiet: async () => ({ userId: "user-1", orgId: "org-1" }),
	authorizeRead: async () => ({ userId: "user-1", orgId: "org-1" }),
}));
vi.mock("@/lib/billing/config", () => ({ isStripeConfigured: () => true, isBillingConfigured: () => true }));
vi.mock("@/lib/billing/queries", () => ({ getOrgBilling: async () => ({ ...billingRow }) }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve: vi.fn() } }) }));
vi.mock("@/lib/billing/sync", () => ({ mapStatus: (s: string) => s }));
vi.mock("@/lib/billing/currency", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/currency")>()),
	displaySaleCurrency: async () => "eur",
}));
vi.mock("@/lib/billing/pricing", () => ({
	getAllAiPrices: vi.fn(),
	getAllPlanPrices: vi.fn(),
	getPlanPrice: async () => live,
}));
vi.mock("@/lib/db", () => {
	/** A `where` that is awaitable as the member count and also takes `.limit()`. */
	const where = () => Object.assign(Promise.resolve([{ n: 2 }]), { limit: async () => [] });
	return {
		getServiceDb: () => ({
			select: () => ({ from: () => ({ where, innerJoin: () => ({ where: async () => [] }) }) }),
		}),
	};
});

import { saleSeatPrice } from "@/lib/billing/subscription-price";
import { getBillingSummary } from "@/lib/rpc/procedures/billing";

beforeEach(() => {
	live.amounts = {};
});

describe("the plan card's price, for an org with no subscription to read", () => {
	it("is the catalog's €18 in the org's sale currency when the Stripe price quotes no euros", async () => {
		live.amounts = { usd: { minor: 2500, currency: "usd" } };
		const s = await getBillingSummary();
		// The modal's twin pins the same 1800 (tests/actions/start-pro.test.ts).
		expect(s.unitAmount).toEqual({ minor: 1800, currency: "eur" });
		expect(s.unitAmount).toEqual(saleSeatPrice(live, "pro", "eur"));
	});

	it("is Stripe's euro price when the sale quotes one", async () => {
		live.amounts = { usd: { minor: 2500, currency: "usd" }, eur: { minor: 2300, currency: "eur" } };
		const s = await getBillingSummary();
		expect(s.unitAmount).toEqual({ minor: 2300, currency: "eur" });
	});
});
