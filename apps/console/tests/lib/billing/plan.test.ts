// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
	COMMUNITY_ENTITLEMENTS,
	entitlementStatus,
	hasAiSubscription,
	hasPlanSubscription,
	hasProviderSubscription,
	isBillingActive,
	isManualGrantExpired,
	PAST_DUE_GRACE_MS,
	planQuotas,
	planStanding,
	resolvePlanQuotas,
} from "@/lib/billing/plan";

// Which capability switches a plan turns on is the ee/ plan ladder's (#7974), tested in
// ee/src/entitlements/entitlements.test.ts. Core keeps the baseline and the metered allowances.

describe("COMMUNITY_ENTITLEMENTS", () => {
	it("is single-tenant with every capability off", () => {
		const switches = Object.entries(COMMUNITY_ENTITLEMENTS).filter(([k]) => k !== "quotas");
		expect(switches.length).toBe(16);
		expect(switches.filter(([, v]) => v !== false)).toEqual([]);
		expect(COMMUNITY_ENTITLEMENTS.quotas).toEqual({
			maxConcurrentJobs: 2,
			priorityLevel: 0,
			includedRunnerMinutes: 200,
			activityRetentionDays: 7,
		});
	});
});

describe("planQuotas", () => {
	it("community gets the baseline allowances", () => {
		expect(planQuotas("community")).toEqual({
			maxConcurrentJobs: 2,
			priorityLevel: 0,
			includedRunnerMinutes: 200,
			activityRetentionDays: 7,
		});
	});

	it("pro raises concurrency, priority, included minutes and retention", () => {
		expect(planQuotas("pro")).toEqual({
			maxConcurrentJobs: 8,
			priorityLevel: 10,
			includedRunnerMinutes: 500,
			activityRetentionDays: 30,
		});
	});

	it("enterprise has unlimited concurrency", () => {
		expect(planQuotas("enterprise")).toEqual({
			maxConcurrentJobs: null,
			priorityLevel: 30,
			includedRunnerMinutes: 20_000,
			activityRetentionDays: 365,
		});
	});

	it("reads a named catalog version the same as the current one while each plan has one", () => {
		for (const plan of ["community", "pro", "enterprise"] as const) {
			expect(planQuotas(plan, "1")).toEqual(planQuotas(plan));
		}
	});

	it("answers the newest known version of the SAME plan for a catalog version this build does not know", () => {
		// A rolled-back build reading a newer build's version never drops the plan to Hobby's allowances.
		for (const plan of ["community", "pro", "enterprise"] as const) {
			expect(planQuotas(plan, "999")).toEqual(planQuotas(plan));
		}
		expect(planQuotas("enterprise", "999")).not.toEqual(COMMUNITY_ENTITLEMENTS.quotas);
	});
});

describe("isBillingActive", () => {
	it("is true only while the subscription is live", () => {
		expect(isBillingActive("active")).toBe(true);
		expect(isBillingActive("trialing")).toBe(true);
	});

	it("is false for every non-live status", () => {
		for (const s of ["none", "past_due", "canceled"] as const) {
			expect(isBillingActive(s)).toBe(false);
		}
	});
});

describe("resolvePlanQuotas", () => {
	it("meters against the plan's allowances while the subscription is live", () => {
		expect(resolvePlanQuotas("pro", "active").includedRunnerMinutes).toBe(500);
		expect(resolvePlanQuotas("enterprise", "trialing").includedRunnerMinutes).toBe(20_000);
	});

	it("falls back to the community allowances when not live", () => {
		for (const [plan, status] of [
			["pro", "canceled"],
			["enterprise", "past_due"],
			["pro", "none"],
		] as const) {
			expect(resolvePlanQuotas(plan, status).includedRunnerMinutes).toBe(200);
		}
	});
});

describe("planStanding", () => {
	const now = new Date("2026-07-13T00:00:00Z");
	const row = {
		plan: "pro" as const,
		status: "active" as const,
		billingProvider: null,
		currentPeriodStart: null,
		currentPeriodEnd: null,
		stripeSubscriptionId: "sub_1",
		paddleSubscriptionId: null,
	};

	it("no billing record is the community plan, not in force", () => {
		expect(planStanding(null, now)).toEqual({ plan: "community", inForce: false });
	});

	it("a live subscription is in force", () => {
		expect(planStanding(row, now)).toEqual({ plan: "pro", inForce: true });
		expect(planStanding({ ...row, status: "trialing" }, now)).toEqual({ plan: "pro", inForce: true });
	});

	it("a subscription that is not live is not in force", () => {
		expect(planStanding({ ...row, status: "canceled" }, now)).toEqual({ plan: "pro", inForce: false });
		expect(planStanding({ ...row, status: "past_due" }, now)).toEqual({ plan: "pro", inForce: false });
	});

	it("a Paddle renewal that failed stays in force for the grace period, then drops", () => {
		const paddle = {
			...row,
			status: "past_due" as const,
			billingProvider: "paddle" as const,
			stripeSubscriptionId: null,
			paddleSubscriptionId: "sub_p",
			currentPeriodStart: new Date(now.getTime() - 1000),
		};
		expect(planStanding(paddle, now).inForce).toBe(true);
		expect(planStanding(paddle, new Date(now.getTime() + PAST_DUE_GRACE_MS)).inForce).toBe(false);
	});

	it("an off-provider grant past its term end is not in force, even while marked active", () => {
		const grant = {
			...row,
			plan: "enterprise" as const,
			stripeSubscriptionId: null,
			currentPeriodEnd: new Date("2026-07-01T00:00:00Z"),
		};
		expect(planStanding(grant, now)).toEqual({ plan: "enterprise", inForce: false });
		expect(planStanding({ ...grant, currentPeriodEnd: new Date("2026-08-01T00:00:00Z") }, now)).toEqual({
			plan: "enterprise",
			inForce: true,
		});
	});
});

describe("isManualGrantExpired", () => {
	const now = new Date("2026-07-13T00:00:00Z");
	const past = new Date("2026-07-01T00:00:00Z");
	const future = new Date("2026-08-01T00:00:00Z");

	it("lapses an off-Stripe grant whose term end has passed", () => {
		expect(
			isManualGrantExpired(
				{ stripeSubscriptionId: null, paddleSubscriptionId: null, currentPeriodEnd: past },
				now,
			),
		).toBe(true);
	});

	it("keeps an off-Stripe grant whose term is still running", () => {
		expect(
			isManualGrantExpired(
				{ stripeSubscriptionId: null, paddleSubscriptionId: null, currentPeriodEnd: future },
				now,
			),
		).toBe(false);
	});

	it("never lapses an open-ended grant (no term end)", () => {
		expect(
			isManualGrantExpired(
				{ stripeSubscriptionId: null, paddleSubscriptionId: null, currentPeriodEnd: null },
				now,
			),
		).toBe(false);
	});

	it("never touches a Stripe-backed subscription, even past its period end", () => {
		// A paying customer's renewal date is the webhook's concern — a late renewal event
		// must not flicker them down to community. Only off-Stripe grants lapse here.
		expect(
			isManualGrantExpired(
				{ stripeSubscriptionId: "sub_123", paddleSubscriptionId: null, currentPeriodEnd: past },
				now,
			),
		).toBe(false);
	});

	it("never touches a Paddle-backed subscription, even past its period end", () => {
		// The Paddle webhook maintains a Paddle subscriber's renewal date exactly as Stripe's does.
		expect(
			isManualGrantExpired(
				{ stripeSubscriptionId: null, paddleSubscriptionId: "sub_01paddle", currentPeriodEnd: past },
				now,
			),
		).toBe(false);
	});

	it("lapses an expired provider-less trial grant", () => {
		// A card-less local trial has no provider object at all — its term end is the only thing
		// that ends it.
		expect(
			isManualGrantExpired(
				{ stripeSubscriptionId: null, paddleSubscriptionId: null, currentPeriodEnd: past },
				now,
			),
		).toBe(true);
	});
});

describe("provider subscription helpers", () => {
	const none = {
		stripeSubscriptionId: null,
		paddleSubscriptionId: null,
		aiStripeSubscriptionId: null,
		aiPaddleSubscriptionId: null,
	};

	it("a row with no subscription id has no provider subscription in any slot", () => {
		expect(hasProviderSubscription(none)).toBe(false);
		expect(hasPlanSubscription(none)).toBe(false);
		expect(hasAiSubscription(none)).toBe(false);
	});

	it("any one of the four subscription id columns counts as a provider subscription", () => {
		for (const key of Object.keys(none)) {
			expect(hasProviderSubscription({ ...none, [key]: "sub_x" })).toBe(true);
		}
	});

	it("keeps the slots apart: an AI subscription does not make the plan provider-backed", () => {
		const aiOnly = { ...none, aiPaddleSubscriptionId: "sub_ai" };
		expect(hasPlanSubscription(aiOnly)).toBe(false);
		expect(hasAiSubscription(aiOnly)).toBe(true);
		// So an expired off-provider plan grant on that row still lapses.
		expect(
			isManualGrantExpired(
				{ ...aiOnly, currentPeriodEnd: new Date("2026-07-01T00:00:00Z") },
				new Date("2026-07-13T00:00:00Z"),
			),
		).toBe(true);
	});
});

describe("entitlementStatus (the Paddle past_due grace, O8)", () => {
	const start = new Date("2026-11-25T00:00:00Z");
	const row = { status: "past_due" as const, billingProvider: "paddle" as const, currentPeriodStart: start };

	it("reads a Paddle past_due row as active inside the 7-day grace", () => {
		expect(entitlementStatus(row, new Date(start.getTime() + PAST_DUE_GRACE_MS - 1))).toBe("active");
	});

	it("drops it once the grace is over", () => {
		expect(entitlementStatus(row, new Date(start.getTime() + PAST_DUE_GRACE_MS))).toBe("past_due");
	});

	it("gives no grace without a period start (fail closed)", () => {
		expect(entitlementStatus({ ...row, currentPeriodStart: null }, start)).toBe("past_due");
	});

	it("leaves Stripe rows exactly as they were: past_due grants nothing", () => {
		expect(entitlementStatus({ ...row, billingProvider: "stripe" }, start)).toBe("past_due");
		expect(entitlementStatus({ ...row, billingProvider: null }, start)).toBe("past_due");
	});

	it("passes every other status through", () => {
		for (const status of ["none", "trialing", "active", "canceled"] as const) {
			expect(entitlementStatus({ ...row, status }, start)).toBe(status);
		}
	});
});
