// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Why a PLAN carries no cost. The runner records `execution_metadata.cost_estimate` on every plan
// (packages/core/provisioner/plan_cost.go): "priced", or "unpriced" with a reason. Before it did, a
// plan the runner never sent for pricing (no INFRACOST_API_KEY) and one Infracost failed on reached
// the console as the same absence, and the review panel said only "not priced" — on prod, 2026-12-21,
// in front of an EKS deploy. This is the one reader of that field.

import { z } from "zod";
import type { PlanCostUnpricedReason } from "@/types/jsonb.types";

const costEstimateSchema = z.object({
	status: z.enum(["priced", "unpriced"]),
	reason: z.enum(["no_pricing_key", "estimate_failed", "no_result"]).optional(),
});

/**
 * The reason a plan was not priced, read from its `execution_metadata.cost_estimate`. Null when the
 * plan was priced, when it predates the field, or when the field is not the runner's shape — the
 * caller then falls back to the generic "not priced", never to an invented reason.
 */
export function readUnpricedReason(costEstimate: unknown): PlanCostUnpricedReason | null {
	const parsed = costEstimateSchema.safeParse(costEstimate);
	if (!parsed.success || parsed.data.status !== "unpriced") return null;
	return parsed.data.reason ?? null;
}

/**
 * The sentence an unpriced plan is explained with, as a catalogue key (`jobs.planCost.notPricedBecause`).
 * `no_pricing_key` names INFRACOST_API_KEY only for a SELF-HOSTED runner: there the reader runs the
 * runner and can set it. Anyone else — a plan an Alethia-operated runner ran, or one whose runner is
 * not known — cannot act on an environment variable they do not own, so for them it is
 * `pricing_unavailable`. `null` is a plan with no recorded reason.
 */
export type UnpricedSentence = "no_pricing_key" | "pricing_unavailable" | "estimate_failed" | "no_result" | "unknown";

/** {@link UnpricedSentence} for a plan's recorded reason and whether a self-hosted runner ran it. */
export function unpricedSentence(reason: PlanCostUnpricedReason | null, selfHostedRunner: boolean): UnpricedSentence {
	if (reason === null) return "unknown";
	if (reason === "no_pricing_key" && !selfHostedRunner) return "pricing_unavailable";
	return reason;
}
