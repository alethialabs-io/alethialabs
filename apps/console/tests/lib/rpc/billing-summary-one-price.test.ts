// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ONE PRICE (page looks 31 Dec and 1 Jan): the Start Pro modal quoted €18.00 a seat while the plan card
// showed $20.00. The modal, the card and the purchase now quote through ONE call, `saleSeatQuote`: what
// checkout would CHARGE, in the currency it charges in (`displaySaleCurrency`). Where Stripe sells and
// its Price bills no euros, nothing is chargeable in euros, so neither surface shows a figure. This is
// the card's half; the modal's twin is in tests/actions/start-pro.test.ts. Both are fed the shape the
// real `getPlanPrice` returns, so a surface that reads another source fails one of the two.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { live, billingRow } = vi.hoisted(() => ({
	live: {
		amounts: {} as Record<string, { minor: number; currency: string }>,
		currency: "usd" as const,
		interval: "month",
		label: "$25 / seat / mo",
		priceQuote: "price_pro_now+price_meter_now" as string | null,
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

import { saleSeatQuote } from "@/lib/billing/subscription-price";
import { getBillingSummary } from "@/lib/rpc/procedures/billing";

beforeEach(() => {
	live.amounts = {};
	live.priceQuote = "price_pro_now+price_meter_now";
});

describe("the plan card's price, for an org with no subscription to read", () => {
	it("is nothing for an EU org when the Stripe Price bills only dollars: checkout could not charge euros", async () => {
		// `getPlanPrice` on a USD-only Price: the euro figure is the catalogue's, so it carries no quote.
		live.amounts = { usd: { minor: 2000, currency: "usd" }, eur: { minor: 1800, currency: "eur" } };
		live.priceQuote = null;
		const s = await getBillingSummary();
		// Neither the catalogue's €18 nor Stripe's $20: the modal's twin pins the same null.
		expect(s.unitAmount).toBeNull();
		expect(saleSeatQuote(live, "pro", "eur", true)).toBeNull();
	});

	it("is Stripe's euro price when the Price bills euros, the figure the modal quotes", async () => {
		live.amounts = { usd: { minor: 2500, currency: "usd" }, eur: { minor: 2300, currency: "eur" } };
		const s = await getBillingSummary();
		expect(s.unitAmount).toEqual({ minor: 2300, currency: "eur" });
		expect(s.unitAmount).toEqual(saleSeatQuote(live, "pro", "eur", true)?.amount);
	});
});
