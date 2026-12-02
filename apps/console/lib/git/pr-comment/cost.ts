// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cost line of one candidate PLAN, read from the estimate the runner already made (GIT-G11).
//
// The cost estimator of a plan is Infracost, run by the runner on every PLAN (packages/core/infracost);
// its breakdown is stored on the job as `execution_metadata.cost_breakdown`. This reads ONLY its
// headline totals — the fields `InfracostBreakdownTotals` names — and nothing of its resources. A
// candidate plan records no environment cost (lib/git/pr-loop/plan-outcome.ts), so the job's own
// breakdown is the only place its estimate lives.
//
// Strict on the shape it renders: an amount is a decimal string or it is not stated, and a currency is
// an ISO 4217 code or the cost is not stated at all, because a comment line in the wrong currency is
// worse than one that says "not estimated".

import { z } from "zod";
import type { InfracostBreakdownTotals } from "@/types/jsonb.types";
import type { PlanCommentCost } from "./render";

/** A decimal amount as Infracost writes one, or not stated. */
const amountSchema = z
	.string()
	.regex(/^-?\d{1,12}(\.\d{1,12})?$/)
	.optional()
	.catch(undefined);

const totalsSchema: z.ZodType<InfracostBreakdownTotals> = z.object({
	currency: z
		.string()
		.regex(/^[A-Z]{3}$/)
		.optional(),
	totalMonthlyCost: amountSchema,
	pastTotalMonthlyCost: amountSchema,
	diffTotalMonthlyCost: amountSchema,
});

/** `value` as a number, or null when not stated. */
function amount(value: string | undefined): number | null {
	if (value === undefined) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/**
 * The cost a stored Infracost breakdown states: its monthly change and its monthly total, in the
 * breakdown's currency (USD when it names none, as Infracost's default). Null when there is no
 * breakdown, its currency is not a code, or it states neither amount.
 */
export function planCostFromBreakdown(raw: unknown): PlanCommentCost | null {
	if (raw === undefined || raw === null) return null;
	const parsed = totalsSchema.safeParse(raw);
	if (!parsed.success) return null;
	const delta = amount(parsed.data.diffTotalMonthlyCost);
	const total = amount(parsed.data.totalMonthlyCost);
	if (delta === null && total === null) return null;
	return { currency: parsed.data.currency ?? "USD", delta, total };
}
