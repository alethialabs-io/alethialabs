// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The catalog versions and the feature registry. Every published version is restated by hand below:
// a published version is the terms someone bought, so changing one in place is a defect even when
// the new figure is right. Publish a new version instead, and add its own literal here.
//
// The `@ts-expect-error` lines below are the proof that a removal, or an experiment on a protected
// control, cannot be expressed. Vitest does not check types, so this file is in the package's
// tsconfig and `check-types` reads it: widening a type makes a directive unused, and that fails CI.
// (tests/availability.test.ts is excluded there: it reads repository files through `node:fs`, this
// package has no Node types, and it holds no type-level assertion.)

import { describe, expect, it } from "vitest";
import {
	AI_CATALOG_VERSIONS,
	AI_PLAN_CATALOG,
	type AiCatalogVersion,
	type AiPlanId,
	aiCatalogVersion,
	type CatalogPlanId,
	currentAiCatalogVersion,
	currentPlanCatalogVersion,
	type ExperimentChange,
	experimentAdds,
	FEATURES,
	FIRST_CATALOG_VERSION,
	featureKeys,
	featuresOfClass,
	isRemovableFeature,
	PROTECTED_FEATURE_KEYS,
	protectedFeatures,
	type RemovableFeatureKey,
	PLAN_CATALOG,
	PLAN_CATALOG_VERSIONS,
	PLAN_SWITCH_KEYS,
	type PlanCatalogVersion,
	planCatalogVersion,
	planMeta,
	RUNNER_MINUTE_OVERAGE_PER_1000,
	UnknownCatalogLineError,
} from "../src/index";

/** Every published organization-plan version, written out by hand. */
const PUBLISHED_PLAN_VERSIONS: readonly PlanCatalogVersion[] = [
	{
		line: "community",
		version: "1",
		since: "2026-12-29",
		price: { usd: 0, eur: 0 },
		overagePer1000: null,
		limits: {
			"jobs.maxConcurrent": 2,
			"jobs.priority": 0,
			"runner.includedMinutes": 200,
			"activity.retentionDays": 7,
			"guestPasses.perMonth": 0,
		},
	},
	{
		line: "pro",
		version: "1",
		since: "2026-12-29",
		price: { usd: 2000, eur: 1800 },
		overagePer1000: { usd: 1200, eur: 1100 },
		limits: {
			"jobs.maxConcurrent": 8,
			"jobs.priority": 10,
			"runner.includedMinutes": 500,
			"activity.retentionDays": 30,
			"guestPasses.perMonth": 3,
		},
	},
	{
		line: "enterprise",
		version: "1",
		since: "2026-12-29",
		price: null,
		overagePer1000: null,
		limits: {
			"jobs.maxConcurrent": null,
			"jobs.priority": 30,
			"runner.includedMinutes": 20_000,
			"activity.retentionDays": 365,
			"guestPasses.perMonth": 10,
		},
	},
];

/** Every published AI-tier version, written out by hand. */
const PUBLISHED_AI_VERSIONS: readonly AiCatalogVersion[] = [
	{
		line: "ai_free",
		version: "1",
		since: "2026-12-29",
		price: { usd: 0, eur: 0 },
		switches: { "ai.advisor": false, "ai.deepReasoning": false },
		limits: {
			"ai.sessionCredits": 130,
			"ai.weeklyCredits": 510,
			"ai.perUserSessionCredits": 130,
			"ai.perUserWeeklyCredits": 510,
		},
	},
	{
		line: "ai_plus",
		version: "1",
		since: "2026-12-29",
		price: { usd: 2000, eur: 1800 },
		switches: { "ai.advisor": true, "ai.deepReasoning": false },
		limits: {
			"ai.sessionCredits": 3_750,
			"ai.weeklyCredits": 15_000,
			"ai.perUserSessionCredits": 2_300,
			"ai.perUserWeeklyCredits": 9_200,
		},
	},
	{
		line: "ai_max",
		version: "1",
		since: "2026-12-29",
		price: { usd: 10000, eur: 9000 },
		switches: { "ai.advisor": true, "ai.deepReasoning": true },
		limits: {
			"ai.sessionCredits": 18_750,
			"ai.weeklyCredits": 75_000,
			"ai.perUserSessionCredits": 11_500,
			"ai.perUserWeeklyCredits": 46_000,
		},
	},
];

/** Each line's version ids, oldest first, organization plans and AI tiers together. */
function versionIdsByLine(): [string, string[]][] {
	const plans = Object.entries(PLAN_CATALOG_VERSIONS).map(([line, versions]): [string, string[]] => [
		line,
		versions.map((v) => v.version),
	]);
	const ai = Object.entries(AI_CATALOG_VERSIONS).map(([line, versions]): [string, string[]] => [
		line,
		versions.map((v) => v.version),
	]);
	return [...plans, ...ai];
}

describe("published catalog versions are sealed", () => {
	it("every organization-plan version is exactly as published", () => {
		expect(Object.values(PLAN_CATALOG_VERSIONS).flat()).toEqual(PUBLISHED_PLAN_VERSIONS);
	});

	it("every AI-tier version is exactly as published", () => {
		expect(Object.values(AI_CATALOG_VERSIONS).flat()).toEqual(PUBLISHED_AI_VERSIONS);
	});

	it("each entry sits under its own line, and version ids are unique within a line", () => {
		for (const [, ids] of versionIdsByLine()) {
			expect(new Set(ids).size).toBe(ids.length);
		}
		for (const [line, versions] of Object.entries(PLAN_CATALOG_VERSIONS)) {
			for (const v of versions) expect(v.line).toBe(line);
		}
		for (const [line, versions] of Object.entries(AI_CATALOG_VERSIONS)) {
			for (const v of versions) expect(v.line).toBe(line);
		}
	});

	// Nothing records yet which version a subscription was sold on, so "no version" is read as the
	// version on sale now (planCatalogVersion). That is only true while each line has one version.
	// Publishing a second one first needs the billing record to carry the version (the price-change
	// mechanism's schema step); lift this test in that change, not before it.
	it("each line still has exactly one version, the first", () => {
		for (const [, ids] of versionIdsByLine()) {
			expect(ids).toEqual([FIRST_CATALOG_VERSION]);
		}
	});
});

describe("version lookup", () => {
	it("reads the current version when no version is given", () => {
		expect(planCatalogVersion("pro")).toBe(currentPlanCatalogVersion("pro"));
		expect(planCatalogVersion("pro", null)).toBe(currentPlanCatalogVersion("pro"));
		expect(aiCatalogVersion("ai_max")).toBe(currentAiCatalogVersion("ai_max"));
	});

	it("reads a named version, and answers null for a version the line never had", () => {
		expect(planCatalogVersion("enterprise", "1")?.limits["runner.includedMinutes"]).toBe(20_000);
		expect(planCatalogVersion("pro", "2")).toBeNull();
		expect(aiCatalogVersion("ai_plus", "1")?.limits["ai.weeklyCredits"]).toBe(15_000);
		expect(aiCatalogVersion("ai_plus", "0")).toBeNull();
	});
	it("a name that is not a line is a named error, never a lower plan", () => {
		// Read from storage past the types: they cannot rule it out at run time.
		const plan: CatalogPlanId = JSON.parse('"platinum"');
		const tier: AiPlanId = JSON.parse('"ai_ultra"');
		expect(() => planCatalogVersion(plan)).toThrow(UnknownCatalogLineError);
		expect(() => planCatalogVersion(plan, "1")).toThrow(UnknownCatalogLineError);
		expect(() => currentPlanCatalogVersion(plan)).toThrow(UnknownCatalogLineError);
		expect(() => aiCatalogVersion(tier)).toThrow(UnknownCatalogLineError);
	});
});

describe("the display catalog reads the current version", () => {
	it("each plan's monthly price is its current version's price", () => {
		expect(planMeta("community").priceMonthly).toEqual({ usd: 0, eur: 0 });
		expect(planMeta("pro").priceMonthly).toEqual({ usd: 2000, eur: 1800 });
		expect(planMeta("enterprise").priceMonthly).toBeUndefined();
		for (const entry of PLAN_CATALOG) {
			expect(entry.priceMonthly ?? null).toEqual(currentPlanCatalogVersion(entry.id).price);
		}
	});

	it("each AI tier's monthly price is its current version's price", () => {
		for (const entry of AI_PLAN_CATALOG) {
			expect(entry.priceMonthly).toEqual(currentAiCatalogVersion(entry.id).price);
		}
	});

	it("the overage rate is the current Pro version's", () => {
		expect(RUNNER_MINUTE_OVERAGE_PER_1000).toEqual({ usd: 1200, eur: 1100 });
	});
});

/** The registry by key, for keys read back from an object as plain strings. */
const SPEC_BY_KEY: ReadonlyMap<string, unknown> = new Map(Object.entries(FEATURES));

describe("the feature registry", () => {
	it("lists every registered key exactly once", () => {
		const keys = featureKeys();
		expect(new Set(keys).size).toBe(keys.length);
		expect([...keys].sort()).toEqual(Object.keys(FEATURES).sort());
	});

	it("every limit of every version is a registered plan or AI limit", () => {
		for (const v of PUBLISHED_PLAN_VERSIONS) {
			for (const key of Object.keys(v.limits)) {
				expect(SPEC_BY_KEY.get(key)).toMatchObject({ kind: "limit", scope: "plan" });
			}
		}
		for (const v of PUBLISHED_AI_VERSIONS) {
			for (const key of Object.keys(v.limits)) {
				expect(SPEC_BY_KEY.get(key)).toMatchObject({ kind: "limit", scope: "ai" });
			}
			for (const key of Object.keys(v.switches)) {
				expect(SPEC_BY_KEY.get(key)).toMatchObject({ kind: "switch", scope: "ai" });
			}
		}
	});

	it("every plan switch is registered as a plan switch", () => {
		for (const key of PLAN_SWITCH_KEYS) expect(FEATURES[key]).toMatchObject({ kind: "switch", scope: "plan" });
	});

	it("names the security controls, and none of them is experimentable", () => {
		expect(featuresOfClass("security")).toEqual(["agentPolicy", "enforcedSso", "sessionPolicy", "requireSecondFactor"]);
		for (const key of featureKeys()) {
			if (FEATURES[key].class === "security") expect(FEATURES[key].experimentable).toBe(false);
		}
	});

	it("protects every sign-in, offboarding, audit and revocation control, the security class included", () => {
		expect(protectedFeatures()).toEqual([
			"sso",
			"customRoles",
			"activityExport",
			"advancedAlerting",
			"agentPolicy",
			"enforcedSso",
			"scim",
			"groupMapping",
			"auditStream",
			"sessionPolicy",
			"requireSecondFactor",
		]);
		expect([...PROTECTED_FEATURE_KEYS].sort()).toEqual(protectedFeatures().sort());
		for (const key of featuresOfClass("security")) expect(FEATURES[key].protected).toBe(true);
		for (const key of featureKeys()) expect(isRemovableFeature(key)).toBe(!FEATURES[key].protected);
		// Teams only gates creating a team; removing it narrows and strands nothing.
		expect(isRemovableFeature("teams")).toBe(true);
	});

	it("no protected feature is experimentable: ending an experiment would take it away again", () => {
		const experimentable = featureKeys().filter((key) => FEATURES[key].experimentable);
		for (const key of PROTECTED_FEATURE_KEYS) expect(experimentable).not.toContain(key);
	});

	it("a protected feature depends only on protected features, and enforced SSO needs SSO", () => {
		expect(FEATURES.enforcedSso.dependsOn).toEqual(["sso"]);
		for (const key of featureKeys()) {
			for (const dep of FEATURES[key].dependsOn) {
				expect(featureKeys()).toContain(dep);
				if (FEATURES[key].protected) expect(FEATURES[dep].protected).toBe(true);
			}
		}
	});

	it("a staff switch-off cannot name a protected feature (a type error, checked here at runtime too)", () => {
		const removable: RemovableFeatureKey[] = featureKeys().filter(isRemovableFeature);
		for (const key of PROTECTED_FEATURE_KEYS) expect(removable).not.toContain(key);
		// @ts-expect-error a protected feature is not a RemovableFeatureKey
		const refused: RemovableFeatureKey = "scim";
		expect(isRemovableFeature(refused)).toBe(false);
		// @ts-expect-error customRoles is protected: revoking a grant is gated on it
		const revocation: RemovableFeatureKey = "customRoles";
		expect(isRemovableFeature(revocation)).toBe(false);
		const teams: RemovableFeatureKey = "teams";
		expect(isRemovableFeature(teams)).toBe(true);
	});

	it("an experiment only adds, for any organization: a switch turned on, a limit raised", () => {
		const turnOn: ExperimentChange = { key: "organizations", on: true };
		expect(experimentAdds(turnOn, false)).toBe(true);
		expect(experimentAdds(turnOn, true)).toBe(false);
		const raise: ExperimentChange = { key: "runner.includedMinutes", raiseTo: 300 };
		// Hobby's 200 minutes may be raised, never lowered.
		expect(experimentAdds(raise, 200)).toBe(true);
		expect(experimentAdds({ key: "runner.includedMinutes", raiseTo: 100 }, 200)).toBe(false);
		expect(experimentAdds({ key: "runner.includedMinutes", raiseTo: 200 }, 200)).toBe(false);
		expect(experimentAdds({ key: "jobs.maxConcurrent", raiseTo: null }, 2)).toBe(true);
		expect(experimentAdds({ key: "jobs.maxConcurrent", raiseTo: 50 }, null)).toBe(false);
		// @ts-expect-error turning a switch OFF is not expressible
		const off: ExperimentChange = { key: "organizations", on: false };
		expect(off.key).toBe("organizations");
		// @ts-expect-error a security control is never part of an experiment
		const security: ExperimentChange = { key: "requireSecondFactor", on: true };
		expect(security.key).toBe("requireSecondFactor");
		// @ts-expect-error nor is any protected control: an experiment may not ADD one either
		const scim: ExperimentChange = { key: "scim", on: true };
		expect(scim.key).toBe("scim");
	});

	it("gives every limit a unit and no switch one", () => {
		for (const key of featureKeys()) {
			const spec = FEATURES[key];
			if (spec.kind === "limit") expect(spec.unit).toBeDefined();
			else expect(spec.unit).toBeUndefined();
		}
	});
});
