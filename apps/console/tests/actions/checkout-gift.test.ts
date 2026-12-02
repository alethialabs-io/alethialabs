// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Keep Pro before a gift ends (#8013), at the checkout action (app/server/actions/checkout.ts), over a
// mocked boundary: on the Paddle rail a gift-held org buys Pro with its first charge on the gift's end,
// priced for its seats, through the same consents and order record as any purchase; on the Stripe rail
// the same purchase is refused with a typed, honest reason BEFORE the embedded card flow can mint
// anything (that flow would otherwise answer with the contract-plan refusal, which is false for a
// gift), while every other Stripe purchase still passes through untouched.

import { formatDate } from "@repo/format";
import { planUnitAmountCents } from "@repo/plan-catalog";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NO_CONSUMER_PERFORMANCE } from "@/lib/billing/immediate-start";

const h = vi.hoisted(() => {
	/** A drizzle-shaped chain: every call returns the chain; awaiting it yields `rows`. */
	function chain(rows: unknown[]) {
		const target: Record<string, unknown> = {};
		const proxy: unknown = new Proxy(target, {
			get(_t, prop) {
				if (prop === "then") return (resolve: (v: unknown) => void) => resolve(rows);
				return () => proxy;
			},
		});
		return proxy;
	}
	return {
		chain,
		authorize: vi.fn(),
		getOrgBilling: vi.fn(),
		providerForOrg: vi.fn(),
		providerById: vi.fn(),
		assertGate: vi.fn(),
		prepareMorOrder: vi.fn(),
		recordPaidOrder: vi.fn(),
		attachPaddleTransaction: vi.fn(),
		cancelUnopenedOrder: vi.fn(),
		giftHeldProEnd: vi.fn(),
	};
});

// Direct card checkout's switch (lib/billing/provider/direct-card.ts) is ON here: these tests are about
// Keep Pro on the Stripe branch, and the switch's own rule is tested in tests/lib/billing/direct-card.test.ts.
vi.mock("@/lib/billing/provider/direct-card", async (importActual) => ({
	...(await importActual<typeof import("@/lib/billing/provider/direct-card")>()),
	directCardCheckoutStatus: () => ({ enabled: true, basis: "test_mode" }),
}));
vi.mock("@/lib/authz/guard", () => ({
	authorize: h.authorize,
	authorizeInOrg: h.authorize,
	currentActor: h.authorize,
}));
vi.mock("@/lib/billing/queries", () => ({ getOrgBilling: h.getOrgBilling }));
vi.mock("@/lib/billing/provider/select", () => ({
	providerForOrg: h.providerForOrg,
	providerById: h.providerById,
	salesProvider: () => "paddle",
}));
vi.mock("@/lib/billing/eligibility", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/billing/eligibility")>();
	return { PaidConversionNotAllowedError: actual.PaidConversionNotAllowedError, assertOrgPaidConversionAllowed: h.assertGate };
});
vi.mock("@/lib/billing/paid-order", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/billing/paid-order")>();
	return {
		orderBillingAddressSchema: actual.orderBillingAddressSchema,
		PaidOrderRefusedError: actual.PaidOrderRefusedError,
		prepareMorOrder: h.prepareMorOrder,
		recordPaidOrder: h.recordPaidOrder,
		attachPaddleTransaction: h.attachPaddleTransaction,
		cancelUnopenedOrder: h.cancelUnopenedOrder,
	};
});
vi.mock("@/lib/billing/purchase-lock", () => ({
	withPurchaseLock: async (_key: string, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
}));
vi.mock("@/lib/billing/seats", () => ({ countBillableSeats: async () => 4 }));
vi.mock("@/lib/gifts/keep-pro", () => ({ giftHeldProEnd: h.giftHeldProEnd }));
vi.mock("@/lib/billing/ai-plan", () => ({ resolveAiTier: async () => "ai_plus" }));
vi.mock("@/lib/billing/paddle/config", () => ({
	getPaddleConfig: () => ({ appUrl: "https://console.example.invalid" }),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => h.chain([{ email: "owner@example.com" }]),
		update: () => h.chain([]),
	}),
}));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/app/server/actions/billing", () => ({
	cancelSubscription: vi.fn(),
	resumeSubscription: vi.fn(),
	changeSubscriptionPlan: vi.fn(),
	createBillingPortalSession: vi.fn(),
}));

import { startCheckout } from "@/app/server/actions/checkout";
import { PaidConversionNotAllowedError } from "@/lib/billing/eligibility";
import type { PurchaseStart } from "@/lib/billing/provider/types";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const ORDER_ID = "33333333-3333-4333-8333-333333333333";
const GIFT_END = new Date("2027-03-14T18:45:00.000Z");

const ORDER = {
	organizationId: ORG,
	placedByUserId: USER,
	capacity: "individual",
	authorityAttestation: null,
	billingCountry: "DE",
	billingState: null,
	vatIdStatus: null,
	vatId: null,
	billingName: "",
	billingAddress: { line1: "Str 1", line2: null, city: "Berlin", postalCode: "10115", region: null, country: "DE" },
};

/** A billing row whose Pro is held by a gift: Pro, active, ending at the gift's end, no subscription. */
function giftedRow() {
	return {
		plan: "pro",
		status: "active",
		aiSubscriptionStatus: "none",
		stripeSubscriptionId: null,
		paddleSubscriptionId: null,
		aiStripeSubscriptionId: null,
		aiPaddleSubscriptionId: null,
		paddleCustomerId: null,
		paddleAddressId: null,
		paddleBusinessId: null,
		currentPeriodEnd: GIFT_END,
	};
}

/** A Paddle adapter whose purchase start is a spy answering a deferred-price checkout. */
function paddleAdapter() {
	return {
		id: "paddle",
		isConfigured: () => true,
		startPurchase: vi.fn(async (): Promise<PurchaseStart> => ({
			kind: "paddle_checkout",
			transactionId: "txn_keep",
			clientToken: "test_tok",
			environment: "sandbox",
			deferredPriceId: "pri_keep_copy",
		})),
	};
}

let adapter: ReturnType<typeof paddleAdapter>;

beforeEach(() => {
	vi.clearAllMocks();
	adapter = paddleAdapter();
	h.authorize.mockResolvedValue({ userId: USER, orgId: ORG });
	h.getOrgBilling.mockResolvedValue(giftedRow());
	h.providerById.mockReturnValue(adapter);
	h.assertGate.mockResolvedValue(undefined);
	h.prepareMorOrder.mockResolvedValue(ORDER);
	h.recordPaidOrder.mockResolvedValue(ORDER_ID);
	h.giftHeldProEnd.mockResolvedValue(GIFT_END);
});

describe("Keep Pro on the Paddle rail", () => {
	beforeEach(() => {
		h.providerForOrg.mockReturnValue("paddle");
	});

	it("sells Pro for the org's seats with its first charge on the gift's end, and nothing before it", async () => {
		const res = await startCheckout({ item: { kind: "plan", plan: "pro" } });
		expect(res).toEqual({
			ok: true,
			data: { provider: "paddle", transactionId: "txn_keep", clientToken: "test_tok", environment: "sandbox" },
		});
		expect(adapter.startPurchase).toHaveBeenCalledWith(
			expect.objectContaining({ item: { kind: "plan", plan: "pro", seats: 4, firstChargeAt: GIFT_END } }),
		);
		// The gate judges the whole recurring sale, per seat — the price the first charge will be.
		const amountMinor = planUnitAmountCents("pro", "usd") * 4;
		expect(h.assertGate).toHaveBeenCalledWith(USER, ORG, { amountMinor, currency: "usd" }, "paddle");
		expect(h.recordPaidOrder).toHaveBeenCalledWith(
			ORDER,
			expect.objectContaining({ productId: "pro", totalMinorUnits: amountMinor, periodDays: 30, renewsAutomatically: true }),
			NO_CONSUMER_PERFORMANCE,
		);
		expect(h.attachPaddleTransaction).toHaveBeenCalledWith(ORDER_ID, "txn_keep", "pri_keep_copy");
	});

	it("asks Paddle for nothing when our consents refuse, gift or not", async () => {
		h.assertGate.mockRejectedValue(new PaidConversionNotAllowedError("terms_not_accepted", "Accept the current Terms first."));
		const res = await startCheckout({ item: { kind: "plan", plan: "pro" } });
		expect(res).toEqual({ ok: false, error: { kind: "conflict", message: "Accept the current Terms first." } });
		expect(adapter.startPurchase).not.toHaveBeenCalled();
		expect(h.recordPaidOrder).not.toHaveBeenCalled();
	});
});

describe("Keep Pro on the Stripe rail", () => {
	beforeEach(() => {
		h.providerForOrg.mockReturnValue("stripe");
	});

	it("refuses with a typed reason that names the gift's end — not the false contract refusal — and starts nothing", async () => {
		const res = await startCheckout({ item: { kind: "plan", plan: "pro" } });
		expect(res).toEqual({
			ok: false,
			error: {
				kind: "conflict",
				code: "keep_pro_unavailable_on_provider",
				message: expect.stringContaining(formatDate(GIFT_END, "date", "UTC")),
			},
		});
		expect(JSON.stringify(res)).not.toContain("contract");
		expect(h.giftHeldProEnd).toHaveBeenCalledWith(ORG, giftedRow());
		expect(h.assertGate).not.toHaveBeenCalled();
		expect(h.recordPaidOrder).not.toHaveBeenCalled();
		expect(adapter.startPurchase).not.toHaveBeenCalled();
	});

	it("leaves a plan purchase with no gift behind it to the existing card flow", async () => {
		h.giftHeldProEnd.mockResolvedValue(null);
		const res = await startCheckout({ item: { kind: "plan", plan: "pro" } });
		expect(res).toEqual({ ok: true, data: { provider: "stripe" } });
	});

	it("does not ask about the gift for a purchase that is not the plan (an AI tier, a credit pack)", async () => {
		const ai = await startCheckout({ item: { kind: "ai_tier", tier: "ai_plus" } });
		expect(ai).toEqual({ ok: true, data: { provider: "stripe" } });
		const pack = await startCheckout({ item: { kind: "credit_pack", packId: "s" } });
		expect(pack).toEqual({ ok: true, data: { provider: "stripe" } });
		expect(h.giftHeldProEnd).not.toHaveBeenCalled();
	});
});
