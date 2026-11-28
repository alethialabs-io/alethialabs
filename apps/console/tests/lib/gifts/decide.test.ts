// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// What redeeming Pro time does (lib/gifts/decide.ts), one case per final ruling of 2026-11-28.

import { describe, expect, it } from "vitest";
import { type CreditBillingRow, type CreditRequest, decideCredit, hasLivePlan, type RunningCredit } from "@/lib/gifts/decide";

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
		...over,
	};
}

/** A running gift or pass. */
function run(source: RunningCredit["source"], endsAt: Date): RunningCredit {
	return { source, endsAt };
}

const GIFT: CreditRequest = { plan: "team", termDays: 30, seats: 5, source: "gift" };
const PASS: CreditRequest = { plan: "team", termDays: 14, seats: null, source: "guest_pass" };

describe("decideCredit — no live plan", () => {
	it("grants Pro for the term from now, with its seats, when there is no row", () => {
		expect(decideCredit(null, GIFT, NOW)).toEqual({
			mode: "granted",
			plan: "team",
			seats: 5,
			startsAt: NOW,
			endsAt: at(30),
			replacesPass: false,
		});
	});

	it("grants over a lapsed off-provider grant and over a cancelled subscription", () => {
		expect(decideCredit(row({ plan: "team", status: "active", currentPeriodEnd: at(-1) }), GIFT, NOW).mode).toBe("granted");
		const cancelled = row({ plan: "team", status: "canceled", stripeSubscriptionId: "sub_1" });
		expect(hasLivePlan(cancelled, NOW)).toBe(false);
		expect(decideCredit(cancelled, PASS, NOW).mode).toBe("granted");
	});
});

describe("decideCredit — Enterprise is a kind refusal", () => {
	it("refuses a gift and a pass on an Enterprise contract or subscription", () => {
		const contract = row({ plan: "enterprise", status: "active", currentPeriodEnd: at(100) });
		const subscribed = row({ plan: "enterprise", status: "active", stripeSubscriptionId: "sub_e", currentPeriodEnd: at(5) });
		for (const r of [contract, subscribed]) {
			expect(decideCredit(r, GIFT, NOW)).toEqual({ mode: "refused", reason: "org_on_enterprise" });
			expect(decideCredit(r, PASS, NOW)).toEqual({ mode: "refused", reason: "org_on_enterprise" });
		}
	});
});

describe("decideCredit — paid Pro is refused while the provider cannot defer a renewal (#8018)", () => {
	it("refuses a gift and a pass for an org paying a Paddle or a Stripe Pro subscription, by default", () => {
		const paddle = row({ plan: "team", status: "active", billingProvider: "paddle", paddleSubscriptionId: "sub_p", currentPeriodEnd: at(12) });
		const stripe = row({ plan: "team", status: "trialing", stripeSubscriptionId: "sub_s", currentPeriodEnd: at(5) });
		for (const r of [paddle, stripe]) {
			expect(decideCredit(r, GIFT, NOW)).toEqual({ mode: "refused", reason: "org_pays_for_pro" });
			expect(decideCredit(r, PASS, NOW)).toEqual({ mode: "refused", reason: "org_pays_for_pro" });
		}
	});

	it("still grants over a cancelled subscription — that org no longer pays", () => {
		const cancelled = row({ plan: "community", status: "canceled", paddleSubscriptionId: "sub_p" });
		expect(decideCredit(cancelled, GIFT, NOW).mode).toBe("granted");
	});
});

describe("decideCredit — paid Pro once the provider can defer (a credit, not a swap)", () => {
	it("defers a provider subscription's renewal from its renewal date", () => {
		const paid = row({ plan: "team", status: "active", billingProvider: "paddle", paddleSubscriptionId: "sub_p", currentPeriodEnd: at(12) });
		expect(decideCredit(paid, GIFT, NOW, null, true)).toEqual({
			mode: "renewal_deferred",
			plan: "team",
			provider: "paddle",
			startsAt: at(12),
			endsAt: at(42),
		});
	});

	it("names Stripe for a Stripe subscription", () => {
		const paid = row({ plan: "team", status: "active", stripeSubscriptionId: "sub_s", currentPeriodEnd: at(5) });
		expect(decideCredit(paid, GIFT, NOW, null, true)).toMatchObject({ mode: "renewal_deferred", provider: "stripe" });
	});
});

describe("decideCredit — Pro with no provider subscription", () => {
	const gifted = row({ plan: "team", status: "active", currentPeriodEnd: at(20) });

	it("a second gift queues behind a running gift", () => {
		expect(decideCredit(gifted, GIFT, NOW, run("gift", at(20)))).toEqual({
			mode: "extended",
			plan: "team",
			startsAt: at(20),
			endsAt: at(50),
		});
	});

	it("a gift redeemed while a guest pass runs replaces the pass from today", () => {
		expect(decideCredit(gifted, GIFT, NOW, run("guest_pass", at(9)))).toEqual({
			mode: "granted",
			plan: "team",
			seats: 5,
			startsAt: NOW,
			endsAt: at(30),
			replacesPass: true,
		});
	});

	it("a guest pass on an org running a gift is refused", () => {
		expect(decideCredit(gifted, PASS, NOW, run("gift", at(20)))).toEqual({ mode: "refused", reason: "org_has_gift" });
	});

	it("extends a local trial or an Early Access grant (no running gift)", () => {
		const trial = row({ plan: "team", status: "trialing", billingProvider: "paddle", currentPeriodEnd: at(3) });
		expect(decideCredit(trial, PASS, NOW)).toMatchObject({ mode: "extended", endsAt: at(17) });
	});

	it("refuses on an open-ended off-provider Pro plan: there is no end to move", () => {
		const open = row({ plan: "team", status: "active", currentPeriodEnd: null });
		expect(decideCredit(open, GIFT, NOW)).toEqual({ mode: "refused", reason: "open_ended_plan" });
	});
});
