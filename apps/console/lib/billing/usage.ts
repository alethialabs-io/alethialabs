// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Managed-runner usage metering (ADR 17/20 §5). The billable unit is **job-minutes**
// (execution time of jobs that ran on a managed runner). Included allowance per plan
// lives in lib/billing/plan.ts (quotas.includedRunnerMinutes) — the source of truth;
// the Stripe graduated meter price (lib/billing/config.ts) must mirror it. Self-hosted
// runners are never metered; we never bill the customer's own cloud compute.

import { type Money, money } from "@repo/format";
import { runnerOverageAmountMinor, type SupportedCurrency } from "@repo/plan-catalog";

/** Threshold (fraction of included) at which we surface a friendly heads-up. */
export const USAGE_ALERT_THRESHOLD = 0.8;

export interface UsageSummary {
	usedMinutes: number;
	includedMinutes: number;
	/** Minutes beyond the included allowance (0 when within plan). */
	overageMinutes: number;
	/**
	 * Estimated overage cost for `overageMinutes` at the overage rate, in the organization's billing
	 * currency — MINOR units with that currency (#4176 part b). EUR for an organization billed in
	 * euros (the meter price's EUR tiers), USD otherwise; the rate per currency is the catalog's
	 * `RUNNER_MINUTE_OVERAGE_PER_1000`, the same numbers the Stripe meter price quotes.
	 */
	overageCost: Money;
	/** Fraction of the included allowance consumed (0..; can exceed 1). */
	pct: number;
	/** True once usage crosses the alert threshold. */
	approaching: boolean;
	/** True once usage exceeds the included allowance. */
	overLimit: boolean;
}

/**
 * Pure usage math: included vs used → overage minutes, cost in `currency`, and progress. No I/O.
 * `includedMinutes` of 0 means everything is overage (pct = Infinity when used > 0). The cost is
 * `runnerOverageAmountMinor`'s — rounded DOWN to whole minor units, as the charge is: a fraction of a
 * cent is never charged, so it is never estimated either.
 */
export function computeUsage(
	usedMinutes: number,
	includedMinutes: number,
	currency: SupportedCurrency,
): UsageSummary {
	const used = Math.max(0, usedMinutes);
	const included = Math.max(0, includedMinutes);
	const overageMinutes = Math.max(0, used - included);
	const overageCost = money(runnerOverageAmountMinor(overageMinutes, currency), currency);
	const pct = included > 0 ? used / included : used > 0 ? Number.POSITIVE_INFINITY : 0;
	return {
		usedMinutes: used,
		includedMinutes: included,
		overageMinutes,
		overageCost,
		pct,
		approaching: pct >= USAGE_ALERT_THRESHOLD,
		overLimit: overageMinutes > 0,
	};
}
