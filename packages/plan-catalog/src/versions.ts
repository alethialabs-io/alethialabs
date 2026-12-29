// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Catalog versions: the terms each sellable line was sold on, one version per change, kept for as
// long as anyone can hold them.
//
// A price change and a change to what a plan includes are the same event: a new VERSION of the line.
// New buyers get the newest version at once; an existing subscriber keeps the version they bought
// until a notice period has passed and their subscription renews (the price-change mechanism the
// console builds on top of this). So the terms of every version must stay readable after a newer one
// is published, which is why the lists below are APPEND-ONLY:
//
//  - never edit a published version, not even a figure that looks wrong: publish a new version;
//  - never remove one while a subscription may still be on it;
//  - the last entry of a line is the version on sale now.
//
// `tests/versions.test.ts` restates every published version by hand, so editing one in place fails
// CI the way editing a sealed legal document does.
//
// The version id is the value `stripe:setup` writes to a Stripe Price's `alethia_catalog_version`
// metadata, so it is a short opaque string. "1" is the version in force when versioning began.
//
// What is NOT here: the capability switches of the organization plans. Deciding what a plan unlocks
// is ee/'s (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md, decision 4), so ee/ keeps those per version in
// ee/src/entitlements/versions.ts, under the same version ids.

import type { AiLimits, AiSwitches, PlanLimits } from "./features";
import type { AiPlanId, CatalogPlanId, PriceByCurrency, SupportedCurrency } from "./index";

/** The version id every line started at. */
export const FIRST_CATALOG_VERSION = "1";

/** The terms of one organization-plan version (Hobby, Pro or Enterprise). */
export interface PlanCatalogVersion {
	readonly line: CatalogPlanId;
	readonly version: string;
	/** The first day these terms applied to a sale, `YYYY-MM-DD`. */
	readonly since: string;
	/**
	 * The monthly price in MINOR units per currency, per seat when the plan is billed per seat.
	 * `null` for a plan with no list price (Enterprise is quoted per contract).
	 */
	readonly price: PriceByCurrency | null;
	/**
	 * The managed-runner overage rate in MINOR units per 1000 minutes, or `null` when the plan does
	 * not sell overage (Hobby stops at its included minutes; Enterprise is priced per contract).
	 */
	readonly overagePer1000: Readonly<Record<SupportedCurrency, number>> | null;
	readonly limits: PlanLimits;
}

/** The terms of one AI-tier version (AI Free, AI Plus or AI Max). */
export interface AiCatalogVersion {
	readonly line: AiPlanId;
	readonly version: string;
	/** The first day these terms applied to a sale, `YYYY-MM-DD`. */
	readonly since: string;
	/** The monthly price in MINOR units per currency. `0` is free. */
	readonly price: PriceByCurrency;
	readonly switches: AiSwitches;
	readonly limits: AiLimits;
}

/** Every published version of every organization-plan line, oldest first. */
export const PLAN_CATALOG_VERSIONS: {
	readonly [L in CatalogPlanId]: readonly [PlanCatalogVersion, ...PlanCatalogVersion[]];
} = {
	community: [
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
	],
	pro: [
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
	],
	enterprise: [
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
	],
};

/**
 * Every published version of every AI line, oldest first. Credits are AI credits (one credit is
 * USD 0.001 of model cost); the session cap is a quarter of the weekly cap, rounded, and the
 * per-member caps bound one seat to part of the organization's pool.
 */
export const AI_CATALOG_VERSIONS: {
	readonly [L in AiPlanId]: readonly [AiCatalogVersion, ...AiCatalogVersion[]];
} = {
	ai_free: [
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
	],
	ai_plus: [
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
	],
	ai_max: [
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
	],
};

/** The last entry of an append-only version list: the version on sale now. */
function newest<T>(versions: readonly [T, ...T[]]): T {
	return versions.at(-1) ?? versions[0];
}

/**
 * A plan or AI tier name that is not a catalog line. The types rule it out; a value read from storage or
 * the network that slipped past them answers this named error (never a lower plan, never a grant).
 */
export class UnknownCatalogLineError extends Error {
	/** The name that is not a line. */
	readonly line: string;
	constructor(line: string) {
		super(`"${line}" is not a plan catalog line.`);
		this.name = "UnknownCatalogLineError";
		this.line = line;
	}
}

/** The published organization-plan versions of `line`; throws {@link UnknownCatalogLineError} for a name that is not one. */
function planLineVersions(line: CatalogPlanId): (typeof PLAN_CATALOG_VERSIONS)[CatalogPlanId] {
	const versions: (typeof PLAN_CATALOG_VERSIONS)[CatalogPlanId] | undefined = PLAN_CATALOG_VERSIONS[line];
	if (!versions) throw new UnknownCatalogLineError(String(line));
	return versions;
}

/** The published AI-tier versions of `line`; throws {@link UnknownCatalogLineError} for a name that is not one. */
function aiLineVersions(line: AiPlanId): (typeof AI_CATALOG_VERSIONS)[AiPlanId] {
	const versions: (typeof AI_CATALOG_VERSIONS)[AiPlanId] | undefined = AI_CATALOG_VERSIONS[line];
	if (!versions) throw new UnknownCatalogLineError(String(line));
	return versions;
}

/** The organization-plan version on sale now for `line`. */
export function currentPlanCatalogVersion(line: CatalogPlanId): PlanCatalogVersion {
	return newest(planLineVersions(line));
}

/** The AI-tier version on sale now for `line`. */
export function currentAiCatalogVersion(line: AiPlanId): AiCatalogVersion {
	return newest(aiLineVersions(line));
}

/**
 * A published organization-plan version, or `null` when `line` has no version with that id. With no
 * `version`, the one on sale now.
 *
 * Reading "no version" as "on sale now" is right only while every line has ONE version: nothing yet
 * records which version a subscription was sold on. `tests/versions.test.ts` holds every line at one
 * version until the billing record carries it, so a second version cannot be published early. The
 * migration that adds that column must backfill {@link FIRST_CATALOG_VERSION} on every existing row:
 * otherwise publishing a second version would move every unrecorded subscriber onto it with no notice.
 */
export function planCatalogVersion(line: CatalogPlanId, version?: string | null): PlanCatalogVersion | null {
	if (version == null) return currentPlanCatalogVersion(line);
	return planLineVersions(line).find((v) => v.version === version) ?? null;
}

/** A published AI-tier version, or `null` when `line` has no version with that id. See {@link planCatalogVersion}. */
export function aiCatalogVersion(line: AiPlanId, version?: string | null): AiCatalogVersion | null {
	if (version == null) return currentAiCatalogVersion(line);
	return aiLineVersions(line).find((v) => v.version === version) ?? null;
}
