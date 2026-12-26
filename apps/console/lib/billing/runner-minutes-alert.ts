// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Usage threshold" for managed runner minutes (alert catalogue #16, `system.usage.threshold`). The AI
// credit half lives in ./ai-spend-alert.ts; this is the other meter. When a job on a managed runner
// ends, the org's minutes for the billing period are compared with its plan's included minutes, and
// crossing 80% (warning) or 100% (critical) is told once per org, period and threshold — the same
// latch the AI half uses, so a busy org is not told again on every job. At 100% an org with a hard
// cap (or on the free plan) has its next job refused by lib/billing/usage-guard.ts.
//
// Not self-resolving: a usage crossing is an event, and the next period starts fresh.

import "server-only";
import { formatQuota } from "@repo/format";
import { USAGE_THRESHOLD_KEY } from "@/lib/alerts/catalog";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { effectiveBillingPeriodStart } from "@/lib/billing/period";
import { entitlementStatus, resolvePlanQuotas } from "@/lib/billing/plan";
import { getOrgBilling } from "@/lib/billing/queries";
import { getServiceDb } from "@/lib/db";
import { queryJobMinutesByOrg } from "@/lib/queries/runner-usage";
import { phantomUsage } from "@/lib/test-org/usage-offset";

/** The fractions of the included minutes that are told, ascending. */
export const RUNNER_MINUTE_THRESHOLDS = [0.8, 1.0] as const;

/** The highest threshold `used` of `included` has crossed, or null. */
export function crossedThreshold(used: number, included: number): number | null {
	if (included <= 0) return null;
	let crossed: number | null = null;
	for (const t of RUNNER_MINUTE_THRESHOLDS) if (used / included >= t) crossed = t;
	return crossed;
}

/**
 * Tells the org once when its managed runner minutes for the period cross a threshold. Best-effort:
 * never throws into the job's status update.
 */
export async function checkRunnerMinutesThreshold(orgId: string): Promise<void> {
	try {
		const billing = await getOrgBilling(orgId).catch(() => null);
		const plan = billing?.plan ?? "community";
		const status = billing ? entitlementStatus(billing) : "none";
		const included = resolvePlanQuotas(plan, status).includedRunnerMinutes;
		const now = new Date();
		const from = effectiveBillingPeriodStart(billing?.currentPeriodStart, billing?.currentPeriodEnd, now);
		const [rows, phantom] = await Promise.all([
			queryJobMinutesByOrg(getServiceDb(), { from, to: now, orgId }),
			phantomUsage(orgId),
		]);
		const used = (rows[0]?.job_minutes ?? 0) + phantom.runnerMinutes;
		const crossed = crossedThreshold(used, included);
		if (crossed === null) return;

		const period = from.toISOString().slice(0, 10);
		const blocks = plan === "community" || billing?.usageHardCap === true;
		emitAlertEventSafe(
			orgId,
			USAGE_THRESHOLD_KEY,
			{
				title: `Runner minutes at ${Math.round(crossed * 100)}% of this period's included minutes`,
				summary:
					crossed >= 1
						? `${formatQuota(used, included)}. ${blocks ? "New jobs wait until the next period or a plan change." : "Further minutes are billed as overage."}`
						: `${formatQuota(used, included)} this billing period.`,
				severity: crossed >= 1 ? "critical" : "warning",
				resource_type: "usage",
				resource_id: `runner-minutes:${period}:${crossed}`,
				subject_key: `usage:runner-minutes:${period}:${crossed}`,
				link: "/~/usage",
			},
			// The latch: one delivery per rule × destination for this period and threshold, ever.
			{ once: `runner-minutes:${period}:${crossed}` },
		);
	} catch {
		// Best-effort: a metering read that failed tells nobody, and the next job checks again.
	}
}
