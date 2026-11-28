// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The usage presets a staff member applies to a test organization (#7985), as phantom counts.
//
// Pure: no I/O. Every limit is read from the place the gate reads it — the plan ladder
// (lib/billing/plan.ts), the AI-tier ladder (lib/billing/ai-plan.ts) and the ceilings table
// (lib/abuse/limits.ts) — so a preset computed here cannot disagree with the gate it is aimed at.
//
// What each preset means, per gate (the comparison each gate makes is what decides "over"):
//   · runner minutes   — assertUsageAllowed blocks at `used >= included`. near = 90%, over = 110%.
//   · daily jobs       — assertJobQuotaAllowed blocks at `used >= cap`. near = 90%, over = the cap.
//   · concurrent jobs  — the claim queue admits while `inflight < max`. near = one slot left,
//                        over = no slot. An unlimited plan (Enterprise) gets 0: it has no cap.
//   · AI session/week  — the AI guard refuses at `used >= cap` (metered) or `used + cost > cap`
//                        (scans). near = 90%, over = the cap.
// `fresh` is 0 everywhere. A phantom is ADDED to what the org really used, so a test organization
// that has really run jobs sees its real usage on top of the preset.
//
// Projects and seats have no gate to aim at: the plans advertise unlimited projects, and a seat is
// billed rather than refused. Seats are still set, as the purchased seat count Pro shows against its
// members (see {@link presetSeats}).

import { abuseLimit } from "@/lib/abuse/limits";
import { type AiTier, aiTierSpec } from "@/lib/billing/ai-plan";
import { planEntitlements } from "@/lib/billing/plan";
import type { BillingPlan } from "@/lib/db/schema/enums";
import type { TestOrgUsagePreset } from "@/lib/db/schema/test-org";

/** The phantom counts one preset produces. */
export interface PhantomUsage {
	runnerMinutes: number;
	dailyJobs: number;
	inflightJobs: number;
	aiSessionCredits: number;
	aiWeeklyCredits: number;
}

/** No phantom usage: the `fresh` preset, and what every organization that is not a test org reads. */
export const NO_PHANTOM_USAGE: Readonly<PhantomUsage> = {
	runnerMinutes: 0,
	dailyJobs: 0,
	inflightJobs: 0,
	aiSessionCredits: 0,
	aiWeeklyCredits: 0,
};

/** 90% of a cap, rounded up, and never the whole cap: "near" must still be admitted. */
function nearOf(cap: number): number {
	return Math.max(0, Math.min(cap - 1, Math.ceil(cap * 0.9)));
}

/**
 * The phantom counts for a preset on a plan and AI tier. `env` reaches the ceilings table's
 * overrides (the free daily job cap); it defaults to `process.env`.
 */
export function phantomUsageFor(
	preset: TestOrgUsagePreset,
	plan: BillingPlan,
	aiTier: AiTier,
	env: Readonly<Record<string, string | undefined>> = process.env,
): PhantomUsage {
	if (preset === "fresh") return { ...NO_PHANTOM_USAGE };
	const { quotas } = planEntitlements(plan);
	const included = quotas.includedRunnerMinutes;
	const maxJobs = quotas.maxConcurrentJobs;
	const dailyCap = abuseLimit("free_daily_jobs", env);
	const ai = aiTierSpec(aiTier);
	if (preset === "near") {
		return {
			runnerMinutes: nearOf(included),
			dailyJobs: nearOf(dailyCap),
			inflightJobs: maxJobs === null ? 0 : Math.max(0, maxJobs - 1),
			aiSessionCredits: nearOf(ai.sessionCredits),
			aiWeeklyCredits: nearOf(ai.weeklyCredits),
		};
	}
	return {
		runnerMinutes: included + Math.max(1, Math.ceil(included * 0.1)),
		dailyJobs: dailyCap,
		inflightJobs: maxJobs ?? 0,
		aiSessionCredits: ai.sessionCredits,
		aiWeeklyCredits: ai.weeklyCredits,
	};
}

/**
 * The purchased seat count a switch writes. Only Pro (`team`) is per-seat; the other plans carry no
 * seat count, exactly as a real Hobby or Enterprise row does. On Pro: `fresh` buys five seats of
 * headroom, `near` buys about 10% over what the members hold (a seat or two to spare), and
 * `over` buys one fewer than the members hold. One billable member cannot be over: a subscription
 * has at least one seat.
 */
export function presetSeats(
	preset: TestOrgUsagePreset,
	plan: BillingPlan,
	billableMembers: number,
): number | null {
	if (plan !== "team") return null;
	const members = Math.max(1, billableMembers);
	if (preset === "fresh") return members + 5;
	if (preset === "near") return Math.max(members, Math.ceil(members / 0.9));
	return Math.max(1, members - 1);
}
