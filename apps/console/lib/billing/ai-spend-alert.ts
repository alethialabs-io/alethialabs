// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { aiTierSpec, resolveAiPlan } from "@/lib/billing/ai-plan";
import { sumCredits } from "@/lib/billing/ai-quota";
import { USAGE_THRESHOLD_KEY } from "@/lib/alerts/catalog";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { phantomUsage } from "@/lib/test-org/usage-offset";

// Included-usage threshold alerting for AI credits. Called fire-and-forget from the metering
// chokepoint (recordAiUsage) after an included AI charge, it re-derives the org's weekly allowance,
// sums this week's included spend, and — if the org has crossed a configured % threshold — emits
// `system.usage.threshold` through the Alerts pipeline (lib/alerts/emit → the org's rules → bound
// destinations).
//
// ONCE PER THRESHOLD PER WEEK. This runs on every charge, so the alert is emitted with
// `once: ai-credits:<week>:<threshold>` (EmitOptions.once): each rule × destination holds a unique
// latch for that key and delivers it once, whatever the rule's throttle. (It used to rely on the
// rule throttle, and a rule with throttle 0 — the CLI's default then — was sent the alert on every
// AI call above 80%.)

const WEEK_MS = 7 * 24 * 3_600_000;

/** Epoch-aligned week bucket start — matches the guard's weekly window. */
function weekBucketStart(now: number): Date {
	return new Date(Math.floor(now / WEEK_MS) * WEEK_MS);
}

/**
 * Configured spend-alert thresholds as fractions of the weekly included allowance. Override
 * with `AI_SPEND_ALERT_THRESHOLDS` (comma-separated percents, e.g. "80,100"); defaults to
 * 80% (warning) + 100% (critical). Invalid/empty → the defaults.
 */
function spendThresholds(): number[] {
	const raw = process.env.AI_SPEND_ALERT_THRESHOLDS;
	if (raw) {
		const parsed = raw
			.split(",")
			.map((p) => Number(p.trim()) / 100)
			.filter((n) => Number.isFinite(n) && n > 0 && n <= 5);
		if (parsed.length > 0) return parsed.sort((a, b) => a - b);
	}
	return [0.8, 1.0];
}

/**
 * Check an org's weekly AI included-spend against the configured thresholds and, when the
 * highest crossed threshold changes bucket, emit a `system.usage.threshold` alert.
 * Best-effort and delivered once per (org, week, threshold) — safe to call on every metered
 * action. No-op when the tier has no weekly cap. Never throws into the caller.
 */
export async function checkAiSpendThreshold(orgId: string): Promise<void> {
	const { tier } = await resolveAiPlan(orgId);
	const spec = aiTierSpec(tier);
	if (spec.weeklyCredits <= 0) return;

	const now = Date.now();
	const weekStart = weekBucketStart(now);
	// A test organization's usage preset (#7985) counts toward the alert exactly as it counts toward
	// the guard, so the alert a real customer would get at 80% fires for the preset too.
	const [spent, phantom] = await Promise.all([
		sumCredits(orgId, "included", weekStart),
		phantomUsage(orgId),
	]);
	const used = spent + phantom.aiWeeklyCredits;
	const pct = used / spec.weeklyCredits;

	// The highest threshold this spend has crossed (thresholds are ascending).
	const thresholds = spendThresholds();
	let crossed: number | null = null;
	for (const t of thresholds) if (pct >= t) crossed = t;
	if (crossed === null) return;

	const day = weekStart.toISOString().slice(0, 10);
	emitAlertEventSafe(
		orgId,
		USAGE_THRESHOLD_KEY,
		{
			title: `Included AI credits at ${Math.round(pct * 100)}% of the weekly allowance`,
			summary: `${used} of ${spec.weeklyCredits} included AI credits used this week (${tier}).`,
			severity: crossed >= 1 ? "critical" : "warning",
			resource_type: "usage",
			resource_id: `ai-credits:${day}:${crossed}`,
			subject_key: `usage:ai-credits:${day}:${crossed}`,
			link: "/~/usage",
		},
		// The latch: one delivery per rule × destination for this week and threshold, ever.
		{ once: `ai-credits:${day}:${crossed}` },
	);
}
