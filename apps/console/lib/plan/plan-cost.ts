// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE reader of a PLAN job's priced totals. The runner stores the Infracost breakdown (or the
// Hetzner list-price one) on the plan job as `execution_metadata.cost_breakdown` — the Go
// `infracost.CostBreakdown`, whose amounts are decimal STRINGS. The job page, the board's review
// panel and the MCP `get_plan_result` all answer "what does this plan cost" from this one function,
// over that one stored value.
//
// Why one: on prod (2026-12-22) plan ec989e29 was priced — its job page read `cost_breakdown`
// and showed $250.24 — while the review panel for the same plan said "not priced". The panel and
// MCP read a second copy, the `environment_cost` row, which the job-status route wrote only when
// the SUCCESS post itself carried `cost_breakdown`; the runner posts its metadata with PROCESSING
// and its SUCCESS with none, so that row was never written. Two readers over two copies disagreed.

import { z } from "zod";
import type { InfracostBreakdownTotals } from "@/types/jsonb.types";

// Infracost amounts are decimal strings; anything else is treated as not stated.
const amountSchema = z.string().optional().catch(undefined);

const costTotalsSchema: z.ZodType<InfracostBreakdownTotals> = z.object({
	// An ISO 4217 code or nothing — `Intl` throws on a code it does not know.
	currency: z
		.string()
		.regex(/^[A-Z]{3}$/)
		.optional()
		.catch(undefined),
	totalMonthlyCost: amountSchema,
	pastTotalMonthlyCost: amountSchema,
	diffTotalMonthlyCost: amountSchema,
});

/** A plan's priced totals: the monthly total after it, the monthly change, and their currency. */
export interface PlanCostTotals {
	/** ISO 4217; "USD" when the breakdown names none (Infracost's default). */
	currency: string;
	/** The monthly total after the plan; null when not stated. */
	totalMonthly: number | null;
	/** The monthly change the plan makes (signed); null when not stated. */
	diffMonthly: number | null;
}

/** Parses a decimal amount string; null when absent or not a finite number. */
function amount(value: string | undefined): number | null {
	if (value === undefined || value.trim() === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/**
 * The priced totals of a plan from its stored `cost_breakdown`. Null when there is no breakdown, it
 * is not the runner's shape, or it states neither a total nor a change — never a fabricated $0.
 */
export function readPlanCostTotals(costBreakdown: unknown): PlanCostTotals | null {
	if (costBreakdown === undefined || costBreakdown === null) return null;
	const parsed = costTotalsSchema.safeParse(costBreakdown);
	if (!parsed.success) return null;
	const totalMonthly = amount(parsed.data.totalMonthlyCost);
	const diffMonthly = amount(parsed.data.diffTotalMonthlyCost);
	if (totalMonthly === null && diffMonthly === null) return null;
	return { currency: parsed.data.currency ?? "USD", totalMonthly, diffMonthly };
}
