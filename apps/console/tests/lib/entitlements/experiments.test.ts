// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The pure half of entitlement experiments (lib/entitlements/experiments.ts): what a definition may
// say, how an organization is bucketed, and who may be assigned — the EU-consumer refusal for a price
// experiment above all. The database half (stickiness, the grant, stopping) is proven against Postgres
// in tests/integration/entitlement-experiments.test.ts.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FEATURES, PROTECTED_FEATURE_KEYS } from "@repo/plan-catalog";
import {
	bucketArm,
	defineExperimentInput,
	type EligibilityFacts,
	eligibility,
	isPriceBearing,
} from "@/lib/entitlements/experiments";
import { PRICE_BEARING_FEATURE_KEYS } from "@/lib/db/schema/entitlement-experiment";
import { LEDGER_SWITCH_KEYS } from "@/lib/entitlements/routed";

const ARMS = [
	{ name: "control", weight: 1, treated: false },
	{ name: "on", weight: 1, treated: true },
];

const DEFINITION = {
	key: "alerting-on-hobby-2027-01",
	featureKey: "alerting",
	arms: ARMS,
	plans: ["community"],
	reason: "Does alerting on Hobby lead to more Pro upgrades?",
};

describe("defineExperimentInput — what a definition may say", () => {
	it("accepts a routed switch with a control and a treated arm", () => {
		expect(defineExperimentInput.safeParse(DEFINITION).success).toBe(true);
	});

	it("refuses a protected feature, a feature with a reader outside the resolver, and a price-bearing one", () => {
		for (const featureKey of [...PROTECTED_FEATURE_KEYS, "organizations", "runner.includedMinutes", "ai.weeklyCredits", "jobs.maxConcurrent"]) {
			expect(defineExperimentInput.safeParse({ ...DEFINITION, featureKey }).success).toBe(false);
		}
	});

	it("refuses arms with no control, no treatment, one arm, duplicate names or a zero weight", () => {
		const treated = { name: "on", weight: 1, treated: true };
		const control = { name: "control", weight: 1, treated: false };
		for (const arms of [
			[treated, { ...treated, name: "on2" }],
			[control, { ...control, name: "control2" }],
			[treated],
			[control, treated, { ...treated }],
			[control, { ...treated, weight: 0 }],
		]) {
			expect(defineExperimentInput.safeParse({ ...DEFINITION, arms }).success).toBe(false);
		}
	});

	it("refuses a key that is not a slug, no plan, and a short reason", () => {
		expect(defineExperimentInput.safeParse({ ...DEFINITION, key: "Alerting On" }).success).toBe(false);
		expect(defineExperimentInput.safeParse({ ...DEFINITION, plans: [] }).success).toBe(false);
		expect(defineExperimentInput.safeParse({ ...DEFINITION, reason: "why" }).success).toBe(false);
	});
});

describe("price-bearing features", () => {
	it("are the features whose value changes what is charged, all registered", () => {
		expect([...PRICE_BEARING_FEATURE_KEYS]).toEqual([
			"runner.includedMinutes",
			"runner.overage",
			"ai.sessionCredits",
			"ai.weeklyCredits",
			"ai.perUserSessionCredits",
			"ai.perUserWeeklyCredits",
		]);
		for (const key of PRICE_BEARING_FEATURE_KEYS) expect(FEATURES[key]).toBeDefined();
	});

	it("include no routed switch today, so no experiment can be a price experiment yet", () => {
		for (const key of LEDGER_SWITCH_KEYS) expect(isPriceBearing(key)).toBe(false);
	});
});

describe("bucketArm — sticky, hashed assignment", () => {
	it("answers the same arm for the same experiment, salt and organization", () => {
		const org = randomUUID();
		const first = bucketArm("exp-a", "salt-0001", org, ARMS);
		for (let i = 0; i < 5; i++) expect(bucketArm("exp-a", "salt-0001", org, ARMS)).toEqual(first);
	});

	it("spreads 10,000 organizations by the weights, within 2 points", () => {
		const arms = [
			{ name: "control", weight: 3, treated: false },
			{ name: "on", weight: 1, treated: true },
		];
		let treated = 0;
		for (let i = 0; i < 10_000; i++) if (bucketArm("exp-spread", "salt-0002", randomUUID(), arms).treated) treated++;
		expect(treated / 10_000).toBeGreaterThan(0.23);
		expect(treated / 10_000).toBeLessThan(0.27);
	});

	it("puts organizations in different arms under a different salt", () => {
		const orgs = Array.from({ length: 200 }, () => randomUUID());
		const a = orgs.map((o) => bucketArm("exp-salt", "salt-aaaa", o, ARMS).name);
		const b = orgs.map((o) => bucketArm("exp-salt", "salt-bbbb", o, ARMS).name);
		expect(a).not.toEqual(b);
	});
});

describe("eligibility — who may be assigned", () => {
	const running = { state: "running" as const, eligibility: { plans: ["community" as const, "pro" as const] }, touchesPrice: false, excludesEuConsumers: true };
	const price = { ...running, touchesPrice: true };
	const facts = (over: Partial<EligibilityFacts> = {}): EligibilityFacts => ({
		plan: "community",
		payerCapacity: null,
		billingCountry: null,
		...over,
	});

	it("assigns nobody to an experiment that is not running", () => {
		expect(eligibility({ ...running, state: "draft" }, facts())).toEqual({ ok: false, reason: "not_running" });
		expect(eligibility({ ...running, state: "stopped" }, facts())).toEqual({ ok: false, reason: "not_running" });
	});

	it("assigns only the plans it names", () => {
		expect(eligibility(running, facts({ plan: "enterprise" }))).toEqual({ ok: false, reason: "plan" });
		expect(eligibility(running, facts({ plan: "pro" }))).toEqual({ ok: true });
	});

	it("never assigns an EU consumer to a price experiment", () => {
		for (const country of ["BG", "IT", "de", " fr "]) {
			expect(eligibility(price, facts({ payerCapacity: "consumer", billingCountry: country }))).toEqual({ ok: false, reason: "eu_consumer" });
		}
	});

	it("never assigns to a price experiment an organization whose capacity or country is undeclared", () => {
		expect(eligibility(price, facts())).toEqual({ ok: false, reason: "buyer_undeclared" });
		expect(eligibility(price, facts({ payerCapacity: "organization", billingCountry: null }))).toEqual({ ok: false, reason: "buyer_undeclared" });
		expect(eligibility(price, facts({ payerCapacity: null, billingCountry: "US" }))).toEqual({ ok: false, reason: "buyer_undeclared" });
		expect(eligibility(price, facts({ payerCapacity: "consumer", billingCountry: "  " }))).toEqual({ ok: false, reason: "buyer_undeclared" });
	});

	it("assigns a business anywhere, and a consumer outside the EU, to a price experiment", () => {
		expect(eligibility(price, facts({ payerCapacity: "organization", billingCountry: "BG" }))).toEqual({ ok: true });
		expect(eligibility(price, facts({ payerCapacity: "consumer", billingCountry: "US" }))).toEqual({ ok: true });
	});

	it("keeps EU consumers out of a feature experiment by default, and assigns an undeclared Hobby organization", () => {
		expect(eligibility(running, facts({ payerCapacity: "consumer", billingCountry: "BG" }))).toEqual({ ok: false, reason: "eu_consumer" });
		expect(eligibility(running, facts({ payerCapacity: "consumer", billingCountry: null }))).toEqual({ ok: false, reason: "buyer_undeclared" });
		expect(eligibility(running, facts())).toEqual({ ok: true });
		expect(eligibility({ ...running, excludesEuConsumers: false }, facts({ payerCapacity: "consumer", billingCountry: "BG" }))).toEqual({ ok: true });
	});
});
