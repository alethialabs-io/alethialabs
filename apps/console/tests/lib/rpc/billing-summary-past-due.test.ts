// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Page looks, 31 Dec: first the card read "Pro · Active" while the row was `past_due` (it took its
// status from Stripe); then, with that fixed, the card read "Pro · Past due" while the org
// switcher's chip read HOBBY (the chip took the ENTITLEMENT answer, `planStanding`). Now:
//  - the ROW decides the card's state; Stripe adds only the price, period and cancel flag while both
//    hold the plan live;
//  - the card's plan and the chip's plan are ONE function, `namedPlan` — the plan as a person names
//    it — so during past due both say Pro (the approved mockup) and the card adds "Past due";
//  - what the org may DO is unchanged: `planStanding` still grants nothing on a Stripe past due.
// One test per source combination; the notice each state draws is billing-panel.test.tsx's.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { retrieve, billingRow } = vi.hoisted(() => ({
	retrieve: vi.fn(),
	billingRow: {
		plan: "pro" as const,
		status: "past_due" as "past_due" | "active" | "canceled",
		billingProvider: null as "paddle" | null,
		stripeCustomerId: "cus_1",
		stripeSubscriptionId: "sub_1",
		paddleSubscriptionId: null,
		stripeSubscriptionEventAt: new Date("2026-10-01T00:00:00Z") as Date | null,
		seats: 3,
		currentPeriodStart: new Date("2026-12-01T00:00:00Z"),
		currentPeriodEnd: new Date("2027-01-01T00:00:00Z") as Date | null,
		manualPlanExpiresAt: null,
	},
}));

vi.mock("@/lib/authz/guard", () => ({
	currentActor: async () => ({ userId: "user-1", orgId: "org-1" }),
	authorizeQuiet: async () => ({ userId: "user-1", orgId: "org-1" }),
	authorizeRead: async () => ({ userId: "user-1", orgId: "org-1" }),
}));
vi.mock("@/lib/billing/config", () => ({ isStripeConfigured: () => true, isBillingConfigured: () => true }));
vi.mock("@/lib/billing/queries", () => ({ getOrgBilling: async () => ({ ...billingRow }) }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => ({ subscriptions: { retrieve } }) }));
vi.mock("@/lib/billing/sync", () => ({ mapStatus: (s: string) => s }));
vi.mock("@/lib/billing/pricing", () => ({
	getAllAiPrices: vi.fn(),
	getPlanPrice: async () => ({ currency: "usd", amounts: {} }),
}));
vi.mock("@/lib/db", () => {
	/** A `where` that is awaitable as the member count and also takes `.limit()`. */
	const where = () => Object.assign(Promise.resolve([{ n: 3 }]), { limit: async () => [] });
	return {
		getServiceDb: () => ({
			select: () => ({ from: () => ({ where, innerJoin: () => ({ where: async () => [] }) }) }),
		}),
	};
});

import { namedPlan, planStanding } from "@/lib/billing/plan";
import { getBillingSummary } from "@/lib/rpc/procedures/billing";

/** A Stripe subscription in `status`, renewing at 1 Feb 2027, billing $20 a seat. */
function subscription(status: string) {
	return {
		status,
		currency: "usd",
		cancel_at_period_end: false,
		items: {
			data: [
				{
					price: { unit_amount: 2000, currency: "usd", recurring: { usage_type: "licensed" } },
					current_period_end: Date.UTC(2027, 1, 1) / 1000,
				},
			],
		},
	};
}

let eventSeconds = 0;

beforeEach(() => {
	retrieve.mockReset();
	billingRow.status = "past_due";
	billingRow.billingProvider = null;
	// A fresh watermark per test, so the subscription cache never answers from the previous one.
	eventSeconds += 60;
	billingRow.stripeSubscriptionEventAt = new Date(Date.UTC(2026, 9, 1, 0, 0, eventSeconds));
});

/** What the shell's plan chip names for the same row (`readWorkspaceContext` reads `namedPlan`). */
function chipPlan(): string {
	return namedPlan({ ...billingRow });
}

/** Whether the plan's paid features are in force — the entitlement answer, which naming never changes. */
function inForce(): boolean {
	return planStanding({ ...billingRow }).inForce;
}

describe("billing.summary when a payment failed", () => {
	it("row past_due + Stripe active: the card is past due, with no next charge — and the chip agrees", async () => {
		retrieve.mockResolvedValue(subscription("active"));
		const s = await getBillingSummary();
		expect(s.state).toBe("past_due");
		expect(s.status).toBe("past_due");
		// No period row: nothing renews while a payment is due, and Stripe's renewal date is not shown.
		expect(s.currentPeriodEnd).toBeNull();
		expect(s.cancelAtPeriodEnd).toBe(false);
		// A Stripe past-due plan grants nothing (no grace on Stripe): the notice's "paused" copy.
		expect(s.pastDueGraceEndsAt).toBeNull();
		// The card and the chip name the same plan, Pro; the features are paused all the same.
		expect(s.plan).toBe("pro");
		expect(chipPlan()).toBe(s.plan);
		expect(inForce()).toBe(false);
	});

	it("both past_due: the card is past due with no next charge, and paid features are paused", async () => {
		retrieve.mockResolvedValue(subscription("past_due"));
		const s = await getBillingSummary();
		expect(s.state).toBe("past_due");
		expect(s.currentPeriodEnd).toBeNull();
		expect(s.pastDueGraceEndsAt).toBeNull();
		expect(s.plan).toBe("pro");
		expect(chipPlan()).toBe(s.plan);
		expect(inForce()).toBe(false);
	});

	it("Stripe unreachable: the row alone answers — past due, not a stale 'Active'", async () => {
		retrieve.mockRejectedValue(new Error("stripe down"));
		const s = await getBillingSummary();
		expect(s.state).toBe("past_due");
		expect(s.plan).toBe("pro");
		expect(chipPlan()).toBe(s.plan);
		expect(inForce()).toBe(false);
	});

	it("row active + Stripe past_due (the webhook not yet applied): the row's Active, but no Stripe price or renewal", async () => {
		billingRow.status = "active";
		retrieve.mockResolvedValue(subscription("past_due"));
		const s = await getBillingSummary();
		expect(s.state).toBe("active");
		expect(s.currentPeriodEnd).toBeNull();
		expect(chipPlan()).toBe(s.plan);
		expect(inForce()).toBe(true);
	});

	it("row active + Stripe active: Stripe's price and renewal date are shown", async () => {
		billingRow.status = "active";
		retrieve.mockResolvedValue(subscription("active"));
		const s = await getBillingSummary();
		expect(s.state).toBe("active");
		expect(s.currentPeriodEnd).toBe("2027-02-01T00:00:00.000Z");
		expect(s.unitAmount?.minor).toBe(2000);
		expect(chipPlan()).toBe(s.plan);
	});

	it("a canceled row is Hobby on the card and the chip alike", async () => {
		billingRow.status = "canceled";
		retrieve.mockResolvedValue(subscription("canceled"));
		const s = await getBillingSummary();
		expect(s.plan).toBe("community");
		expect(chipPlan()).toBe("community");
	});
});
