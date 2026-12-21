// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What `get_plan_result` says about a plan beyond the in-app plan result: how many resources it adds,
// changes and destroys, the digest its verify receipt signed, how much the environment's monthly
// cost moves if it is applied, and the OpenTofu engine it asked for, ran and why (IAC-P2f).

import "server-only";
import { and, eq } from "drizzle-orm";
import { appliedState } from "@/lib/approvals/binding";
import { currentActor } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { type Tx, withActorScope } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { planIacEngine } from "@/lib/iac-engine/metadata";
import { readUnpricedReason } from "@/lib/plan/cost-estimate";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";
import { parsePlanJSON } from "@/lib/plan/parse-plan";
import { readPlanResult } from "@/lib/rpc/procedures/jobs";
import type { PlanFacts } from "./reads";

/** A SHA-256 as the runner signs it: exactly 64 lowercase hex characters. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The resource counts of a stored plan, or nulls when there is none or it does not parse. */
export function planCounts(planResult: Record<string, unknown> | undefined): Pick<PlanFacts, "adds" | "changes" | "destroys"> {
	if (!planResult) return { adds: null, changes: null, destroys: null };
	try {
		const { counts } = parsePlanJSON(planResult);
		// A replacement creates one resource and destroys another, so it counts on both sides.
		return {
			adds: counts.create + counts.replace,
			changes: counts.update,
			destroys: counts.delete + counts.replace,
		};
	} catch {
		return { adds: null, changes: null, destroys: null };
	}
}

/**
 * The priced total of plan `planJobId` in the actor's org, read from the breakdown the runner stored
 * on the plan job through lib/plan/plan-cost.ts — the reader the job page and the board's review
 * panel use. Null when there is no such plan in the org or it is not priced.
 */
async function pricedPlan(tx: Tx, actor: Actor, planJobId: string) {
	const [row] = await tx
		.select({ environment_id: jobs.environment_id, metadata: jobs.execution_metadata })
		.from(jobs)
		.where(and(eq(jobs.id, planJobId), eq(jobs.org_id, actor.orgId)))
		.limit(1);
	if (!row?.environment_id) return null;
	const totals = readPlanCostTotals(row.metadata?.cost_breakdown);
	if (!totals) return null;
	return { environment_id: row.environment_id, total_monthly: totals.totalMonthly, currency: totals.currency };
}

/**
 * The monthly cost change applying plan `planJobId` would make: its priced total minus the priced
 * total of the plan the environment's latest successful deploy applied, or minus nothing when nothing
 * was deployed there. Null when the plan is not priced, when the deployed state did not come from a
 * reviewed plan or that plan is not priced, or when the two are in different currencies.
 */
export async function planCostDelta(
	actor: Actor,
	planJobId: string,
): Promise<PlanFacts["monthly_cost_delta"]> {
	return withActorScope(actor, async (tx) => {
		const priced = await pricedPlan(tx, actor, planJobId);
		if (!priced || priced.total_monthly === null) return null;
		const applied = await appliedState(tx, priced.environment_id);
		let baseline = 0;
		if (applied) {
			if (!applied.planJobId) return null;
			const deployed = await pricedPlan(tx, actor, applied.planJobId);
			if (!deployed || deployed.total_monthly === null || deployed.currency !== priced.currency) return null;
			baseline = deployed.total_monthly;
		}
		return { amount_minor: Math.round((priced.total_monthly - baseline) * 100), currency: priced.currency };
	});
}

/**
 * The facts `get_plan_result` adds for job `jobId`. The plan result is read through the in-app read,
 * which authorizes the caller for the job before anything else is read.
 */
export async function readPlanFacts(jobId: string): Promise<PlanFacts> {
	const result = await readPlanResult(jobId);
	const actor = await currentActor();
	const metadata = result.execution_metadata;
	const digest = metadata?.verify_receipt?.receipt?.plan_sha256;
	return {
		...planCounts(metadata?.plan_result),
		plan_sha256: digest && SHA256_HEX.test(digest) ? digest : null,
		monthly_cost_delta: await planCostDelta(actor, jobId),
		cost_unpriced_reason: readUnpricedReason(metadata?.cost_estimate),
		iac_engine: planIacEngine(metadata),
	};
}
