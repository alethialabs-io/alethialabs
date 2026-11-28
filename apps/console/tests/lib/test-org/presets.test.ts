// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The usage presets (#7985). Each expectation is stated against the GATE's own comparison, read from
// the gate's own source of the limit, so a preset that stops landing where its name says (a "near"
// that is already refused, an "over" that is still admitted) fails here rather than in a test run
// by hand against a live organization.

import { describe, expect, it } from "vitest";
import { abuseLimit } from "@/lib/abuse/limits";
import { AI_TIERS, type AiTier } from "@/lib/billing/ai-plan";
import { planEntitlements } from "@/lib/billing/plan";
import type { BillingPlan } from "@/lib/db/schema/enums";
import { NO_PHANTOM_USAGE, phantomUsageFor, presetSeats } from "@/lib/test-org/presets";

const PLANS: BillingPlan[] = ["community", "team", "enterprise"];
const TIERS: AiTier[] = ["ai_free", "ai_plus", "ai_max"];
const NO_ENV = {};

describe.each(PLANS.flatMap((p) => TIERS.map((t) => [p, t] as const)))("%s with %s", (plan, tier) => {
	const { quotas } = planEntitlements(plan);
	const ai = AI_TIERS[tier];
	const dailyCap = abuseLimit("free_daily_jobs", NO_ENV);

	it("fresh adds nothing", () => {
		expect(phantomUsageFor("fresh", plan, tier, NO_ENV)).toEqual(NO_PHANTOM_USAGE);
	});

	it("near is admitted by every gate, and at least 89% of each limit", () => {
		const p = phantomUsageFor("near", plan, tier, NO_ENV);
		// assertUsageAllowed admits while used < included.
		expect(p.runnerMinutes).toBeLessThan(quotas.includedRunnerMinutes);
		expect(p.runnerMinutes / quotas.includedRunnerMinutes).toBeGreaterThanOrEqual(0.89);
		// assertJobQuotaAllowed admits while used < cap.
		expect(p.dailyJobs).toBeLessThan(dailyCap);
		// The claim queue admits while inflight < max: one slot left, none on an unlimited plan.
		expect(p.inflightJobs).toBe(quotas.maxConcurrentJobs === null ? 0 : quotas.maxConcurrentJobs - 1);
		// The AI guard (metered) admits while used < cap.
		expect(p.aiSessionCredits).toBeLessThan(ai.sessionCredits);
		expect(p.aiWeeklyCredits).toBeLessThan(ai.weeklyCredits);
		expect(p.aiWeeklyCredits / ai.weeklyCredits).toBeGreaterThanOrEqual(0.89);
	});

	it("over is refused by every gate that binds the plan", () => {
		const p = phantomUsageFor("over", plan, tier, NO_ENV);
		expect(p.runnerMinutes).toBeGreaterThan(quotas.includedRunnerMinutes);
		expect(p.dailyJobs).toBeGreaterThanOrEqual(dailyCap);
		// The claim queue refuses at inflight >= max; an unlimited plan has no cap to fill.
		expect(p.inflightJobs).toBe(quotas.maxConcurrentJobs ?? 0);
		expect(p.aiSessionCredits).toBeGreaterThanOrEqual(ai.sessionCredits);
		expect(p.aiWeeklyCredits).toBeGreaterThanOrEqual(ai.weeklyCredits);
	});
});

describe("the daily job cap follows its override", () => {
	it("reads ALETHIA_FREE_DAILY_JOB_QUOTA the way the gate does", () => {
		const env = { ALETHIA_FREE_DAILY_JOB_QUOTA: "10" };
		expect(phantomUsageFor("near", "community", "ai_free", env).dailyJobs).toBe(9);
		expect(phantomUsageFor("over", "community", "ai_free", env).dailyJobs).toBe(10);
	});
});

describe("presetSeats", () => {
	it("sets no seat count on the flat plans", () => {
		expect(presetSeats("over", "community", 3)).toBeNull();
		expect(presetSeats("near", "enterprise", 3)).toBeNull();
	});

	it("on Pro: headroom when fresh, about 10% to spare when near, one short when over", () => {
		expect(presetSeats("fresh", "team", 3)).toBe(8);
		expect(presetSeats("near", "team", 3)).toBe(4);
		expect(presetSeats("near", "team", 10)).toBe(12);
		expect(presetSeats("over", "team", 3)).toBe(2);
	});

	it("never writes fewer than one seat", () => {
		expect(presetSeats("over", "team", 1)).toBe(1);
		expect(presetSeats("over", "team", 0)).toBe(1);
	});
});
