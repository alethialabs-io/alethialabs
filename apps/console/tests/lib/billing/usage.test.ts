// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { computeUsage, USAGE_ALERT_THRESHOLD } from "@/lib/billing/usage";
import { describe, expect, it } from "vitest";
import { money } from "@repo/format";

describe("computeUsage", () => {
	it("is all headroom when well within the allowance", () => {
		const u = computeUsage(100, 500, "usd");
		expect(u.overageMinutes).toBe(0);
		expect(u.overageCost).toEqual(money(0, "usd"));
		expect(u.pct).toBeCloseTo(0.2);
		expect(u.approaching).toBe(false);
		expect(u.overLimit).toBe(false);
	});

	it("flags approaching at the alert threshold", () => {
		const u = computeUsage(USAGE_ALERT_THRESHOLD * 500, 500, "usd");
		expect(u.approaching).toBe(true);
		expect(u.overLimit).toBe(false);
	});

	it("computes overage minutes and cost beyond the allowance", () => {
		const u = computeUsage(800, 500, "usd"); // 300 over
		expect(u.overageMinutes).toBe(300);
		// MINOR units with the currency attached (#4176 part b), asserted as a LITERAL: an identity
		// against the rate alone would still pass if the unit silently moved back to dollars.
		expect(u.overageCost).toEqual(money(360, "usd")); // $3.60
		expect(u.overLimit).toBe(true);
		expect(u.pct).toBeCloseTo(1.6);
	});

	// "EUR in the EU" (ruling 2026-12-29): an organization billed in euros is estimated at the meter
	// price's EUR rate (€0.011 / minute), not shown a dollar figure.
	it("estimates in EUR for an organization billed in EUR", () => {
		const u = computeUsage(800, 500, "eur"); // 300 over
		expect(u.overageCost).toEqual(money(330, "eur")); // €3.30
	});

	// Stripe rounds the graduated meter line to the nearest cent, so the estimate does too: flooring it
	// read one cent under the invoice (1,505 EUR minutes is 1,655.5c — €16.56 on the bill).
	it("rounds the cost estimate to the nearest minor unit, as the invoice does", () => {
		expect(computeUsage(501, 500, "usd").overageCost).toEqual(money(1, "usd")); // 1.2c → $0.01
		expect(computeUsage(2005, 500, "eur").overageCost).toEqual(money(1656, "eur")); // 1,655.5c → €16.56
		expect(computeUsage(500.3, 500, "usd").overageCost).toEqual(money(0, "usd")); // 0.36c → $0.00
	});

	it("clamps negatives and handles a zero allowance", () => {
		expect(computeUsage(-5, 500, "usd").usedMinutes).toBe(0);
		const z = computeUsage(10, 0, "usd");
		expect(z.overageMinutes).toBe(10);
		expect(z.pct).toBe(Number.POSITIVE_INFINITY);
	});
});
