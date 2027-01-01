// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// What the Billing page's own plan card shows (components/settings/billing/plan-card-model.ts,
// org-settings design 2026-12-31, billing Δ1–Δ3, Δ8): every card kind, every foot, every period row.

import { describe, expect, it } from "vitest";
import type { EnterpriseLayout } from "@/components/enterprise/enterprise-billing";
import { isGrantedEnterprise, periodRow, planCardKind, planFoot } from "@/components/settings/billing/plan-card-model";
import type { BillingSummary } from "@/lib/rpc/procedures/billing";

type CardSummary = Pick<BillingSummary, "plan" | "state" | "cancelAtPeriodEnd" | "canManageBilling" | "currentPeriodEnd" | "subscribed">;

/** A billing admin's active Pro, overridden by `over`. */
function card(over: Partial<CardSummary> = {}): CardSummary {
	return {
		plan: "pro",
		state: "active",
		cancelAtPeriodEnd: false,
		canManageBilling: true,
		currentPeriodEnd: "2028-05-01T00:00:00.000Z",
		subscribed: true,
		...over,
	};
}

const PLAIN: EnterpriseLayout = { alert: null, planCard: "default", section: null };
const GRANTED = card({ plan: "enterprise", state: "active", currentPeriodEnd: null, subscribed: false });

describe("isGrantedEnterprise", () => {
	it("is Enterprise on the row, no subscription, and no standing that draws its own card", () => {
		expect(isGrantedEnterprise(GRANTED, PLAIN)).toBe(true);
	});

	it("waits for the Enterprise read: until it answers the card is the plain one", () => {
		expect(isGrantedEnterprise(GRANTED, null)).toBe(false);
	});

	it("is not a contract, a pilot, or a plan with a subscription", () => {
		expect(isGrantedEnterprise(GRANTED, { alert: null, planCard: "enterprise", section: "contract" })).toBe(false);
		expect(isGrantedEnterprise(GRANTED, { alert: null, planCard: "pilot_base", section: "pilot" })).toBe(false);
		expect(isGrantedEnterprise(card({ plan: "enterprise" }), PLAIN)).toBe(false);
		expect(isGrantedEnterprise(card({ plan: "community", state: "none", subscribed: false }), PLAIN)).toBe(false);
	});
});

describe("planCardKind", () => {
	it("reads a gift first, then granted Enterprise, then Hobby, then paid", () => {
		expect(planCardKind(card(), PLAIN, true)).toBe("gift");
		expect(planCardKind(GRANTED, PLAIN, false)).toBe("granted_enterprise");
		expect(planCardKind(card({ plan: "community", state: "none", subscribed: false }), PLAIN, false)).toBe("hobby");
		expect(planCardKind(card({ plan: "community", state: "canceled", subscribed: false }), PLAIN, false)).toBe("hobby");
		expect(planCardKind(card(), PLAIN, false)).toBe("paid");
		expect(planCardKind(card({ state: "past_due" }), PLAIN, false)).toBe("paid");
	});
});

describe("planFoot", () => {
	it("is nothing for a viewer without the billing permission, whatever the card (Δ8)", () => {
		for (const s of [card(), GRANTED, card({ plan: "community", state: "none", subscribed: false })]) {
			const summary = { ...s, canManageBilling: false };
			expect(planFoot(summary, planCardKind(summary, PLAIN, false), "open")).toEqual({ kind: "none" });
		}
	});

	it("is Cancel or Resume on a subscription, read from cancelAtPeriodEnd (R6 F-36)", () => {
		expect(planFoot(card(), "paid", "open")).toEqual({ kind: "lifecycle", resume: false });
		expect(planFoot(card({ state: "past_due", cancelAtPeriodEnd: true }), "paid", "open")).toEqual({ kind: "lifecycle", resume: true });
	});

	it("is Change to a paid plan on granted Enterprise, open or closed (Δ1)", () => {
		expect(planFoot(GRANTED, "granted_enterprise", "closed")).toEqual({ kind: "change_to_paid" });
		expect(planFoot(GRANTED, "granted_enterprise", "open")).toEqual({ kind: "change_to_paid" });
	});

	it("on Hobby, is the sentence while nothing is on sale and Start Pro otherwise (Δ2)", () => {
		const hobby = card({ plan: "community", state: "none", subscribed: false });
		expect(planFoot(hobby, "hobby", "closed")).toEqual({ kind: "not_on_sale" });
		expect(planFoot(hobby, "hobby", "open")).toEqual({ kind: "start_pro" });
		expect(planFoot(hobby, "hobby", "pending")).toEqual({ kind: "pending" });
		// A failed read falls through to the button: the purchase path still refuses a closed market.
		expect(planFoot(hobby, "hobby", "unknown")).toEqual({ kind: "start_pro" });
	});

	it("never offers Cancel plan without a subscription behind the plan (the seeded demo org)", () => {
		// An off-provider grant is written `active`; the state alone used to draw Cancel plan.
		const grant = card({ plan: "pro", subscribed: false });
		expect(planFoot(grant, "paid", "open")).toEqual({ kind: "none" });
		expect(planFoot(card({ plan: "enterprise", subscribed: false }), "paid", "open")).toEqual({ kind: "none" });
	});

	it("is Keep Pro while a gift holds the plan", () => {
		expect(planFoot(card(), "gift", "open")).toEqual({ kind: "keep_pro" });
	});
});

describe("periodRow", () => {
	const date = "2028-05-01T00:00:00.000Z";

	it("is the next charge while an active plan renews and charges", () => {
		expect(periodRow(card(), true)).toEqual({ kind: "next_charge", date });
		expect(periodRow(card(), false)).toEqual({ kind: "renews", date });
	});

	it("is Free until during the trial, and Ends once set to cancel", () => {
		expect(periodRow(card({ state: "trialing" }), true)).toEqual({ kind: "free_until", date });
		expect(periodRow(card({ state: "canceling", cancelAtPeriodEnd: true }), true)).toEqual({ kind: "ends", date });
		expect(periodRow(card({ state: "trialing", cancelAtPeriodEnd: true }), true)).toEqual({ kind: "ends", date });
	});

	it("a grant with no subscription ENDS on its period end, and an open-ended one has no row", () => {
		expect(periodRow(card({ subscribed: false }), true)).toEqual({ kind: "ends", date });
		expect(periodRow(card({ subscribed: false, currentPeriodEnd: null }), true)).toEqual({ kind: "none" });
		// A card-less trial still says when it is free until.
		expect(periodRow(card({ state: "trialing", subscribed: false }), true)).toEqual({ kind: "free_until", date });
	});

	it("is nothing while past due (the notice says what to do), or without a period end", () => {
		expect(periodRow(card({ state: "past_due" }), true)).toEqual({ kind: "none" });
		expect(periodRow(card({ state: "past_due", cancelAtPeriodEnd: true }), true)).toEqual({ kind: "none" });
		expect(periodRow(card({ currentPeriodEnd: null }), true)).toEqual({ kind: "none" });
	});
});
