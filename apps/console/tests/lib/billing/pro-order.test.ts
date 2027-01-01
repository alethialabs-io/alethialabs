// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The Pro order a Checkout sells and the Start Pro modal quotes (lib/billing/pro-order.ts).

import { describe, expect, it } from "vitest";
import { PRO_FIRST_MONTH_FREE_DAYS, proOrder, proOrderSeats } from "@/lib/billing/pro-order";

describe("proOrder", () => {
	it("Pay now is charged today, for the billable seats", () => {
		expect(proOrder(1, "pay-now")).toEqual({ seats: 1, trialDays: null });
		expect(proOrder(4, "pay-now")).toEqual({ seats: 4, trialDays: null });
	});

	it("a free first month carries its days, and the same seats", () => {
		expect(proOrder(3, "first-month-free")).toEqual({ seats: 3, trialDays: PRO_FIRST_MONTH_FREE_DAYS });
		expect(PRO_FIRST_MONTH_FREE_DAYS).toBe(30);
	});

	it("never bills fewer than one seat: the buyer holds one", () => {
		expect(proOrderSeats(0)).toBe(1);
		expect(proOrderSeats(-2)).toBe(1);
		expect(proOrderSeats(2)).toBe(2);
	});
});
