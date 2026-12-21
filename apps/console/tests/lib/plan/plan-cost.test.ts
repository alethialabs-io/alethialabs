// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE reader of a plan's priced totals (lib/plan/plan-cost.ts), shared by the job page, the board's
// review panel and MCP get_plan_result. Fed the shape the runner records — the Go
// `infracost.CostBreakdown`, amounts as decimal strings — with the totals prod plan ec989e29 logged.

import { describe, expect, it } from "vitest";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";

const RECORDED = {
	version: "0.2",
	currency: "USD",
	totalMonthlyCost: "250.2400",
	totalHourlyCost: "0.3428",
	pastTotalMonthlyCost: "0",
	diffTotalMonthlyCost: "250.2400",
	timeGenerated: "2026-12-22T08:41:12Z",
	projects: [{ name: "plan", breakdown: { resources: [], totalMonthlyCost: "250.2400", totalHourlyCost: "0.3428" } }],
	summary: { total_monthly: 250.24, total_hourly: 0.3428, diff_monthly: 250.24, resources_with_cost: 5, resources_free: 0, total_resources: 5 },
};

describe("readPlanCostTotals", () => {
	it("reads the runner's recorded breakdown", () => {
		expect(readPlanCostTotals(RECORDED)).toEqual({ currency: "USD", totalMonthly: 250.24, diffMonthly: 250.24 });
	});

	it("reads a Hetzner list-price breakdown in euros", () => {
		expect(readPlanCostTotals({ currency: "EUR", totalMonthlyCost: "19.9900", diffTotalMonthlyCost: "19.9900" })).toEqual({
			currency: "EUR",
			totalMonthly: 19.99,
			diffMonthly: 19.99,
		});
	});

	it("defaults the currency to USD, and drops one that is not a code", () => {
		expect(readPlanCostTotals({ currency: "dollars", totalMonthlyCost: "5" })?.currency).toBe("USD");
		expect(readPlanCostTotals({ totalMonthlyCost: "5" })?.currency).toBe("USD");
	});

	it("keeps a change with no stated total, rather than inventing one", () => {
		expect(readPlanCostTotals({ diffTotalMonthlyCost: "-3.5" })).toEqual({ currency: "USD", totalMonthly: null, diffMonthly: -3.5 });
	});

	it.each([
		["absent", undefined],
		["null", null],
		["not an object", "250.24"],
		["stating neither amount", { currency: "USD" }],
		["blank amounts", { totalMonthlyCost: "", diffTotalMonthlyCost: " " }],
		["unparseable amounts", { totalMonthlyCost: "lots" }],
	])("is null when the breakdown is %s — never a fabricated $0", (_name, value) => {
		expect(readPlanCostTotals(value)).toBeNull();
	});
});
