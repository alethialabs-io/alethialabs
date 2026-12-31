// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `billing.summary`'s `unitAmount` is what the subscription bills, in the currency it bills in — for
// both providers, in euros and dollars. 2026-12-01: an org that bought Pro through Paddle was charged
// €15.00 net + €3.00 BG VAT, and the Billing page's plan card said "$20.00/mo · $20.00/seat": the
// summary never read the Paddle subscription and took the price list's BASE currency. The Paddle
// figure comes from the local transaction mirror plus the price list already fetched — no Paddle call.

import { money } from "@repo/format";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = {
	organizationId: string;
	plan: "pro";
	status: "active";
	billingProvider: "stripe" | "paddle";
	stripeCustomerId: string | null;
	stripeSubscriptionId: string | null;
	stripeSubscriptionEventAt: Date | null;
	paddleSubscriptionId: string | null;
	aiStripeSubscriptionId: null;
	aiPaddleSubscriptionId: null;
	seats: number;
	currentPeriodStart: Date | null;
	currentPeriodEnd: Date | null;
	cancelEffectiveAt: null;
};

const { retrieve, state } = vi.hoisted(() => ({
	retrieve: vi.fn(),
	state: {
		row: null as Row | null,
		transactions: [] as { currency: string; subtotalMinor: number; origin: string | null; status: string }[],
	},
}));

vi.mock("@/lib/authz/guard", () => ({
	currentActor: async () => ({ userId: "user-1", orgId: "org-1" }),
	authorizeQuiet: async () => ({ userId: "user-1", orgId: "org-1" }),
	authorizeRead: async () => ({ userId: "user-1", orgId: "org-1" }),
}));
vi.mock("@/lib/billing/config", () => ({
	isStripeConfigured: () => true,
	isBillingConfigured: () => true,
	deploymentMode: () => "hosted",
}));
vi.mock("@/lib/billing/queries", () => ({ getOrgBilling: async () => state.row }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve } }) }));
vi.mock("@/lib/billing/sync", () => ({ mapStatus: (s: string) => s }));
// The Pro price list as Paddle's preview overlays it: a $20 base, €15 for the eurozone.
const PRO_PRICE = { currency: "usd", amounts: { usd: money(2000, "usd"), eur: money(1500, "eur") } };
vi.mock("@/lib/billing/pricing", () => ({
	getAllAiPrices: vi.fn(),
	getAllPlanPrices: async () => ({ pro: PRO_PRICE }),
	getPlanPrice: async () => PRO_PRICE,
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				// The member count awaits `where`; the Paddle mirror read goes on to order and limit; the
				// viewer's own membership (`readCanRedeem`) limits with no order and finds no row.
				where: () =>
					Object.assign(Promise.resolve([{ n: 1 }]), {
						orderBy: () => ({ limit: async () => state.transactions }),
						limit: async () => [],
					}),
				// The seat holders (`readSeatHolders`) join the user table; none here.
				innerJoin: () => ({ where: async () => [] }),
			}),
		}),
	}),
}));

import { getBillingSummary } from "@/lib/rpc/procedures/billing";

const PERIOD_END = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
let watermark = 0;

/** A billing row for `provider`, one seat on Pro. */
function row(provider: "stripe" | "paddle"): Row {
	watermark += 1;
	return {
		organizationId: "org-1",
		plan: "pro",
		status: "active",
		billingProvider: provider,
		stripeCustomerId: provider === "stripe" ? "cus_1" : null,
		stripeSubscriptionId: provider === "stripe" ? "sub_1" : null,
		// A fresh watermark per test, so each one misses the subscription cache.
		stripeSubscriptionEventAt: new Date(Date.UTC(2026, 10, 1, 0, 0, watermark)),
		paddleSubscriptionId: provider === "paddle" ? "sub_01paddle" : null,
		aiStripeSubscriptionId: null,
		aiPaddleSubscriptionId: null,
		seats: 1,
		currentPeriodStart: new Date(Date.now() - 24 * 60 * 60 * 1000),
		currentPeriodEnd: PERIOD_END,
		cancelEffectiveAt: null,
	};
}

/** A live Stripe subscription billing in `currency` on a USD-based price with a €15 option. */
function stripeSubscription(currency: string) {
	return {
		status: "active",
		currency,
		cancel_at_period_end: false,
		items: {
			data: [
				{
					price: {
						unit_amount: 2000,
						currency: "usd",
						currency_options: { usd: { unit_amount: 2000 }, eur: { unit_amount: 1500 } },
						recurring: { usage_type: "licensed" },
					},
					current_period_end: Math.floor(PERIOD_END.getTime() / 1000),
				},
			],
		},
	};
}

beforeEach(() => {
	retrieve.mockReset();
	state.transactions = [];
});

describe("billing.summary's unit amount is the subscription's own currency", () => {
	it("Paddle, EUR: €15 from the mirrored transaction's currency — not the $20 list base", async () => {
		state.row = row("paddle");
		state.transactions = [{ currency: "EUR", subtotalMinor: 1500, origin: "web", status: "completed" }];
		expect((await getBillingSummary()).unitAmount).toEqual(money(1500, "eur"));
		expect(retrieve).not.toHaveBeenCalled();
	});

	it("Paddle, USD: $20", async () => {
		state.row = row("paddle");
		state.transactions = [{ currency: "USD", subtotalMinor: 2000, origin: "web", status: "completed" }];
		expect((await getBillingSummary()).unitAmount).toEqual(money(2000, "usd"));
	});

	it("Stripe, EUR: the subscription's EUR currency option (€15), not the price's USD unit amount", async () => {
		state.row = row("stripe");
		retrieve.mockResolvedValue(stripeSubscription("eur"));
		expect((await getBillingSummary()).unitAmount).toEqual(money(1500, "eur"));
		expect(retrieve).toHaveBeenCalledWith("sub_1", { expand: ["items.data.price.currency_options", "latest_invoice"] });
	});

	it("Stripe, USD: the price's own $20", async () => {
		state.row = row("stripe");
		retrieve.mockResolvedValue(stripeSubscription("usd"));
		expect((await getBillingSummary()).unitAmount).toEqual(money(2000, "usd"));
	});
});
