// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The choices the test-organization switcher offers (#7985), named the way the product names them.
// No I/O and no server import, so the staff toolbar (a client component) and the routes read the
// same lists. Plan and AI-tier names come from @repo/plan-catalog, the copy every billing surface
// uses; nothing here restates a price or a limit.
//
// There are THREE org plans, not four: the catalog's `team` plan is the one sold as "Pro". A
// "Team" choice would name a plan the billing schema does not have.

import { aiPlanMeta, planMeta, type AiPlanId, type PlanId } from "@repo/plan-catalog";
import type { TestOrgUsagePreset } from "./usage-presets";

/** The org plans, in upgrade order. Kept structurally equal to the `billing_plan` enum. */
export const PLAN_IDS = ["community", "team", "enterprise"] as const satisfies readonly PlanId[];

/** The AI tiers, in upgrade order. Kept structurally equal to lib/billing/ai-plan.ts `AiTier`. */
export const AI_TIER_IDS = ["ai_free", "ai_plus", "ai_max"] as const satisfies readonly AiPlanId[];

/** A select option. */
export interface SwitchOption<T extends string> {
	value: T;
	label: string;
}

/** The plan choices, labelled with the catalog's names (Hobby, Pro, Enterprise). */
export const PLAN_OPTIONS: SwitchOption<(typeof PLAN_IDS)[number]>[] = PLAN_IDS.map((value) => ({
	value,
	label: planMeta(value).name,
}));

/** The AI-tier choices, labelled with the catalog's names. */
export const AI_TIER_OPTIONS: SwitchOption<(typeof AI_TIER_IDS)[number]>[] = AI_TIER_IDS.map(
	(value) => ({ value, label: aiPlanMeta(value).name }),
);

/** The usage-preset choices. */
export const USAGE_OPTIONS: SwitchOption<TestOrgUsagePreset>[] = [
	{ value: "fresh", label: "Fresh — nothing used" },
	{ value: "near", label: "Near the limit — about 90%" },
	{ value: "over", label: "Over the limit" },
];

/** The staff badge's text: "Test org · Pro". */
export function testOrgBadgeLabel(plan: PlanId): string {
	return `Test org · ${planMeta(plan).name}`;
}
