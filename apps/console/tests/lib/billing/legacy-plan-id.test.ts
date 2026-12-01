// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7989 — the Pro plan's id is `pro`; the pre-rename `team` is still accepted from the payment
// providers and the staff app for one release, and nothing else is widened.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	acceptLegacyProId,
	LEGACY_PRO_PLAN_ID,
	normalizeProviderPlanValue,
	providerPlanId,
} from "@/lib/billing/legacy-plan-id";
import { billingPlan } from "@/lib/db/schema/enums";

describe("the legacy Pro id", () => {
	it("is not a plan the schema has any more", () => {
		expect(billingPlan.enumValues).toEqual(["community", "pro", "enterprise"]);
		expect(billingPlan.enumValues).not.toContain(LEGACY_PRO_PLAN_ID);
	});
});

describe("providerPlanId", () => {
	it("maps the legacy id to pro and passes every real plan through", () => {
		expect(providerPlanId("team")).toBe("pro");
		expect(providerPlanId("pro")).toBe("pro");
		expect(providerPlanId("community")).toBe("community");
		expect(providerPlanId("enterprise")).toBe("enterprise");
	});

	it("names no plan for anything else, so a malformed value cannot widen entitlements", () => {
		for (const v of ["owner", "Team", "", " team", undefined, null, 1, {}]) {
			expect(providerPlanId(v)).toBeNull();
		}
	});
});

describe("normalizeProviderPlanValue", () => {
	it("rewrites only the legacy id", () => {
		expect(normalizeProviderPlanValue("team")).toBe("pro");
		expect(normalizeProviderPlanValue("ai_plus")).toBe("ai_plus");
		expect(normalizeProviderPlanValue("enterprise")).toBe("enterprise");
	});
});

describe("acceptLegacyProId", () => {
	const plan = z.preprocess(acceptLegacyProId, z.enum(billingPlan.enumValues));

	it("lets a staff-app request naming `team` through as `pro`", () => {
		expect(plan.parse("team")).toBe("pro");
		expect(plan.parse("pro")).toBe("pro");
	});

	it("leaves every other value for the schema to refuse", () => {
		expect(plan.safeParse("owner").success).toBe(false);
		expect(plan.safeParse(undefined).success).toBe(false);
	});
});
