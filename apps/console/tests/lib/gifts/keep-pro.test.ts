// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// Keep Pro before a gift ends (lib/gifts/keep-pro.ts, #8019): which billing rows can hold gifted Pro
// at all. Whether the row's end is a credit's end is the database half, read by `giftHeldProEnd`.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));

import { type KeepProRow, ownProPeriodEnd } from "@/lib/gifts/keep-pro";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const END = new Date("2027-02-28T09:30:00.000Z");

/** A gift-shaped row (Pro, active, no subscription), overridden by `over`. */
function row(over: Partial<KeepProRow> = {}): KeepProRow {
	return { plan: "team", status: "active", stripeSubscriptionId: null, paddleSubscriptionId: null, currentPeriodEnd: END, ...over };
}

describe("ownProPeriodEnd", () => {
	it("answers the end of a running Pro period the org holds with no subscription", () => {
		expect(ownProPeriodEnd(row(), NOW)).toEqual(END);
		expect(ownProPeriodEnd(row({ status: "trialing" }), NOW)).toEqual(END);
	});

	it("is null for a subscription, a lapsed or open-ended period, another plan, or no row", () => {
		expect(ownProPeriodEnd(row({ paddleSubscriptionId: "sub_1" }), NOW)).toBeNull();
		expect(ownProPeriodEnd(row({ stripeSubscriptionId: "sub_1" }), NOW)).toBeNull();
		expect(ownProPeriodEnd(row({ currentPeriodEnd: NOW }), NOW)).toBeNull();
		expect(ownProPeriodEnd(row({ currentPeriodEnd: null }), NOW)).toBeNull();
		expect(ownProPeriodEnd(row({ status: "canceled" }), NOW)).toBeNull();
		expect(ownProPeriodEnd(row({ plan: "enterprise" }), NOW)).toBeNull();
		expect(ownProPeriodEnd(row({ plan: "community" }), NOW)).toBeNull();
		expect(ownProPeriodEnd(null, NOW)).toBeNull();
	});
});
