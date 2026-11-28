// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// What redeeming plan time does (lib/gifts/decide.ts), one case per ruling of 2026-11-28: no plan →
// granted; same or lower plan → deferred (locally, or at the provider); higher plan → upgraded for
// the term over the org's own plan.

import { describe, expect, it } from "vitest";
import { type CreditBillingRow, decideCredit, hasLivePlan } from "@/lib/gifts/decide";

const DAY = 86_400_000;
const NOW = new Date("2026-12-01T00:00:00.000Z");
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

/** A billing row with no plan, overridden by `over`. */
function row(over: Partial<CreditBillingRow> = {}): CreditBillingRow {
	return {
		plan: "community",
		status: "none",
		billingProvider: null,
		stripeSubscriptionId: null,
		paddleSubscriptionId: null,
		currentPeriodStart: null,
		currentPeriodEnd: null,
		giftPlan: null,
		giftPlanEndsAt: null,
		...over,
	};
}

const PRO_30 = { plan: "team" as const, termDays: 30, seats: 5 };
const ENT_90 = { plan: "enterprise" as const, termDays: 90, seats: null };

describe("decideCredit — no live plan", () => {
	it("grants the plan for the term from now, with its seats, when there is no row", () => {
		expect(decideCredit(null, PRO_30, NOW)).toEqual({
			mode: "granted",
			plan: "team",
			seats: 5,
			startsAt: NOW,
			endsAt: at(30),
		});
	});

	it("grants over a lapsed off-provider grant and over a cancelled subscription", () => {
		const lapsed = row({ plan: "team", status: "active", currentPeriodEnd: at(-1) });
		expect(decideCredit(lapsed, PRO_30, NOW).mode).toBe("granted");
		const cancelled = row({ plan: "team", status: "canceled", stripeSubscriptionId: "sub_1" });
		expect(hasLivePlan(cancelled, NOW)).toBe(false);
		expect(decideCredit(cancelled, PRO_30, NOW).mode).toBe("granted");
	});
});

describe("decideCredit — a live plan of the same or a higher rank (a credit, not a swap)", () => {
	it("moves an off-provider term end out by the term", () => {
		const grant = row({ plan: "team", status: "active", currentPeriodEnd: at(10) });
		expect(decideCredit(grant, PRO_30, NOW)).toEqual({ mode: "extended", plan: "team", startsAt: at(10), endsAt: at(40) });
	});

	it("extends a local trial the same way", () => {
		const trial = row({ plan: "team", status: "trialing", billingProvider: "paddle", currentPeriodEnd: at(3) });
		expect(decideCredit(trial, PRO_30, NOW)).toMatchObject({ mode: "extended", endsAt: at(33) });
	});

	it("a lower gift on an Enterprise contract defers the contract's end", () => {
		const contract = row({ plan: "enterprise", status: "active", currentPeriodEnd: at(100) });
		expect(decideCredit(contract, PRO_30, NOW)).toMatchObject({ mode: "extended", endsAt: at(130) });
	});

	it("refuses on an open-ended off-provider plan: there is no end to move", () => {
		const open = row({ plan: "enterprise", status: "active", currentPeriodEnd: null });
		expect(decideCredit(open, PRO_30, NOW)).toEqual({ mode: "refused", reason: "open_ended_plan" });
	});

	it("defers a provider subscription's renewal from its renewal date", () => {
		const paid = row({ plan: "team", status: "active", billingProvider: "paddle", paddleSubscriptionId: "sub_p", currentPeriodEnd: at(12) });
		expect(decideCredit(paid, PRO_30, NOW)).toEqual({
			mode: "renewal_deferred",
			plan: "team",
			provider: "paddle",
			startsAt: at(12),
			endsAt: at(42),
		});
	});

	it("names Stripe for a Stripe subscription", () => {
		const paid = row({ plan: "enterprise", status: "active", stripeSubscriptionId: "sub_s", currentPeriodEnd: at(5) });
		expect(decideCredit(paid, PRO_30, NOW)).toMatchObject({ mode: "renewal_deferred", provider: "stripe" });
	});
});

describe("decideCredit — a higher plan (up for the term, then back)", () => {
	it("over a paid Pro subscription: an overlay from now, the renewal deferred at the provider", () => {
		const paid = row({ plan: "team", status: "active", stripeSubscriptionId: "sub_s", currentPeriodEnd: at(20) });
		expect(decideCredit(paid, ENT_90, NOW)).toEqual({
			mode: "upgraded",
			plan: "enterprise",
			startsAt: NOW,
			endsAt: at(90),
			underlying: { kind: "provider", provider: "stripe" },
		});
	});

	it("over an off-provider Pro grant: the grant's own end moves out by the term", () => {
		const grant = row({ plan: "team", status: "active", currentPeriodEnd: at(20) });
		expect(decideCredit(grant, ENT_90, NOW)).toMatchObject({
			mode: "upgraded",
			endsAt: at(90),
			underlying: { kind: "local", newPeriodEnd: at(110) },
		});
	});

	it("a second Enterprise gift continues a live Enterprise overlay from its end", () => {
		const overlaid = row({
			plan: "team",
			status: "active",
			stripeSubscriptionId: "sub_s",
			currentPeriodEnd: at(20),
			giftPlan: "enterprise",
			giftPlanEndsAt: at(45),
		});
		expect(decideCredit(overlaid, ENT_90, NOW)).toMatchObject({ mode: "upgraded", startsAt: at(45), endsAt: at(135) });
	});

	it("an expired overlay is not continued", () => {
		const stale = row({ plan: "team", status: "active", currentPeriodEnd: at(20), giftPlan: "enterprise", giftPlanEndsAt: at(-2) });
		expect(decideCredit(stale, ENT_90, NOW)).toMatchObject({ mode: "upgraded", startsAt: NOW });
	});
});
