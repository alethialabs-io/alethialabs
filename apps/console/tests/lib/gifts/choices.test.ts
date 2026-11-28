// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The pure half of the "Where should Pro go?" step (lib/gifts/choices.ts): what each organization is
// on, and what redeeming would do there — the same `decideCredit` redemption runs, plus the role gate.
// The reads need a database and are not run here.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { choiceOutcome, choicePlan, creditFor } from "@/lib/gifts/choices";
import type { CreditBillingRow } from "@/lib/gifts/decide";

const DAY = 86_400_000;
const NOW = new Date("2026-11-28T12:00:00.000Z");
const GIFT = creditFor("gift", 90, "team");
const PASS = creditFor("pass", 14, "team");

/** A billing row, Hobby unless overridden. */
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

const IN_30 = new Date(NOW.getTime() + 30 * DAY);
const offProviderPro = row({ plan: "team", status: "active", currentPeriodStart: NOW, currentPeriodEnd: IN_30 });

describe("choicePlan", () => {
	it("reads each plan an organization can be on", () => {
		expect(choicePlan(null, null, NOW)).toBe("hobby");
		expect(choicePlan(row({ plan: "enterprise", status: "active" }), null, NOW)).toBe("enterprise");
		expect(choicePlan(offProviderPro, { source: "gift", endsAt: IN_30 }, NOW)).toBe("pro_gift");
		expect(choicePlan(offProviderPro, { source: "guest_pass", endsAt: IN_30 }, NOW)).toBe("pro_guest_pass");
		expect(choicePlan(row({ plan: "team", status: "trialing", currentPeriodEnd: IN_30 }), null, NOW)).toBe("pro_trial");
		expect(choicePlan(row({ plan: "team", status: "active", stripeSubscriptionId: "sub_1", currentPeriodEnd: IN_30 }), null, NOW)).toBe("pro");
	});
});

describe("choiceOutcome", () => {
	it("starts Pro now on Hobby", () => {
		const out = choiceOutcome(null, GIFT, null, true, NOW);
		expect(out).toEqual({
			kind: "granted",
			startsAt: NOW.toISOString(),
			endsAt: new Date(NOW.getTime() + 90 * DAY).toISOString(),
			replacesPass: false,
		});
	});

	it("replaces a running guest pass with a gift", () => {
		const out = choiceOutcome(offProviderPro, GIFT, { source: "guest_pass", endsAt: IN_30 }, true, NOW);
		expect(out.kind === "granted" && out.replacesPass).toBe(true);
	});

	it("queues a gift behind a running gift", () => {
		const out = choiceOutcome(offProviderPro, GIFT, { source: "gift", endsAt: IN_30 }, true, NOW);
		expect(out).toEqual({
			kind: "extended",
			startsAt: IN_30.toISOString(),
			endsAt: new Date(IN_30.getTime() + 90 * DAY).toISOString(),
			after: "gift",
		});
	});

	it("blocks an org that pays for Pro: the renewal deferral is not built yet (#8018)", () => {
		const paid = row({ plan: "team", status: "active", stripeSubscriptionId: "sub_1", currentPeriodEnd: IN_30 });
		expect(choiceOutcome(paid, GIFT, null, true, NOW)).toEqual({ kind: "blocked", reason: "org_pays_for_pro", until: null });
	});

	it("blocks what the server refuses, and roles that cannot redeem", () => {
		expect(choiceOutcome(row({ plan: "enterprise", status: "active" }), GIFT, null, true, NOW)).toEqual({
			kind: "blocked",
			reason: "org_on_enterprise",
			until: null,
		});
		expect(choiceOutcome(offProviderPro, PASS, { source: "gift", endsAt: IN_30 }, true, NOW)).toEqual({
			kind: "blocked",
			reason: "org_has_gift",
			until: IN_30.toISOString(),
		});
		expect(choiceOutcome(null, GIFT, null, false, NOW)).toEqual({ kind: "blocked", reason: "not_owner_or_admin", until: null });
	});
});
