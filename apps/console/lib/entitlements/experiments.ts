// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Entitlement experiments (lib/db/schema/entitlement-experiment.ts): defining one, assigning an
// organization to an arm, and stopping one.
//
// THE RULES, each held here and again in the database:
//
//  1. ADD ONLY. A treatment switches a feature on or raises a limit (`ExperimentChange` in
//     `@repo/plan-catalog` cannot express a removal). The grant it writes has source `experiment`,
//     which entitlement_grant refuses to carry a switch-off, and the resolver composes an experiment
//     grant only when it adds (ee/src/entitlements/compose.ts). Nobody gets less than their plan.
//  2. ROUTED FEATURES ONLY. A treatment on a feature with a reader outside the resolver would be
//     honoured in one place and not another (./routed.ts), and a protected feature is never varied.
//  3. NO PRICE EXPERIMENT ON AN EU CONSUMER. A treatment on a feature that changes what an
//     organization is charged (`PRICE_BEARING_FEATURE_KEYS`) is a price experiment: it must exclude EU
//     consumers, and an organization whose capacity or billing country is undeclared is refused
//     rather than guessed at (fail closed). Founder ruling 2026-12-29; counsel question R2-L1.
//  4. STICKY. An organization's arm is the SHA-1 of `key.salt.orgId` against the arms' weights, decided
//     once and stored; the assignment row is append-only, so a later change of weights reshuffles
//     nobody, and asking again answers the stored arm.
//
// Assignment is a write the resolver does not make on a read: the job or route that assigns calls
// `assignToExperiment` (none is wired yet: the experiment routes and the admin page wait for the
// founder's sign-off on the UI and counsel's answers to R2-L1/R2-L2).

import { createHash, randomBytes } from "node:crypto";
import { currentPlanCatalogVersion, type FeatureKey } from "@repo/plan-catalog";
import { and, eq, isNull, like } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import {
	type EntitlementExperiment,
	entitlementExperiment,
	entitlementExperimentAssignment,
	entitlementGrant,
	organizationBilling,
} from "@/lib/db/schema";
import { billingPlan, type BillingPlan } from "@/lib/db/schema/enums";
import { isEuConsumer } from "@/lib/billing/eu-consumer";
import type { EntitlementExperimentArm } from "@/types/jsonb.types";
import { LEDGER_SWITCH_KEYS } from "./routed";

/**
 * The features whose value changes what an organization is charged: the included runner minutes and
 * whether overage is billed (the Stripe meter's tiers), and the AI tier's included credits (what a
 * top-up is bought against). A treatment on one of them is a price experiment.
 */
export const PRICE_BEARING_FEATURE_KEYS = [
	"runner.includedMinutes",
	"runner.overage",
	"ai.sessionCredits",
	"ai.weeklyCredits",
	"ai.perUserSessionCredits",
	"ai.perUserWeeklyCredits",
] as const satisfies readonly FeatureKey[];

/** Whether a treatment on `key` changes what an organization is charged. */
export function isPriceBearing(key: FeatureKey): boolean {
	return PRICE_BEARING_FEATURE_KEYS.some((k) => k === key);
}

/** The arms an experiment is defined with: at least two, unique names, positive integer weights, one control. */
const armsSchema = z
	.array(z.object({ name: z.string().trim().min(1).max(40), weight: z.number().int().min(1).max(10_000), treated: z.boolean() }))
	.min(2)
	.max(10)
	.refine((arms) => new Set(arms.map((a) => a.name)).size === arms.length, "arm names must be unique")
	.refine((arms) => arms.some((a) => !a.treated) && arms.some((a) => a.treated), "an experiment needs a control arm and a treated arm");

/** What staff send to define an experiment. Its treatment can only switch a routed feature on. */
export const defineExperimentInput = z.object({
	key: z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/),
	featureKey: z.enum(LEDGER_SWITCH_KEYS),
	arms: armsSchema,
	plans: z.array(z.enum(billingPlan.enumValues)).min(1),
	reason: z.string().trim().min(10).max(2000),
});

/** A validated experiment definition. */
export type DefineExperimentInput = z.infer<typeof defineExperimentInput>;

/** Records experiment `input` as a draft, by `actor`. The salt is drawn here, never chosen by a caller. */
export async function defineExperiment(input: DefineExperimentInput, actor: string): Promise<EntitlementExperiment> {
	const [row] = await getServiceDb()
		.insert(entitlementExperiment)
		.values({
			key: input.key,
			featureKey: input.featureKey,
			effect: "enable",
			arms: input.arms,
			salt: randomBytes(8).toString("hex"),
			eligibility: { plans: input.plans },
			touchesPrice: isPriceBearing(input.featureKey),
			excludesEuConsumers: true,
			reason: input.reason,
			createdBy: actor,
		})
		.returning();
	return row;
}

/**
 * The arm `orgId` falls in: the first 32 bits of SHA-1(`key.salt.orgId`), as a fraction of 2^32,
 * against the arms' cumulative weights. Deterministic, so the same inputs always answer the same arm.
 */
export function bucketArm(key: string, salt: string, orgId: string, arms: readonly EntitlementExperimentArm[]): EntitlementExperimentArm {
	const total = arms.reduce((sum, a) => sum + a.weight, 0);
	const point = (createHash("sha1").update(`${key}.${salt}.${orgId}`).digest().readUInt32BE(0) / 2 ** 32) * total;
	let cumulative = 0;
	for (const arm of arms) {
		cumulative += arm.weight;
		if (point < cumulative) return arm;
	}
	return arms[arms.length - 1];
}

/** The billing facts eligibility is decided from. */
export interface EligibilityFacts {
	plan: BillingPlan;
	payerCapacity: string | null;
	billingCountry: string | null;
}

/** Why an organization is not assigned. */
export type IneligibleReason = "not_running" | "plan" | "eu_consumer" | "buyer_undeclared";

/**
 * Whether an organization with `facts` may be assigned to `experiment`, or why not. A price experiment
 * never takes an EU consumer, and never an organization whose capacity or country is undeclared: the
 * country decides whether the consumer rule applies, so an unknown one is not read as "not EU".
 */
export function eligibility(
	experiment: Pick<EntitlementExperiment, "state" | "eligibility" | "touchesPrice" | "excludesEuConsumers">,
	facts: EligibilityFacts,
): { ok: true } | { ok: false; reason: IneligibleReason } {
	if (experiment.state !== "running") return { ok: false, reason: "not_running" };
	if (!experiment.eligibility.plans.includes(facts.plan)) return { ok: false, reason: "plan" };
	if (!experiment.touchesPrice && !experiment.excludesEuConsumers) return { ok: true };
	const capacity = facts.payerCapacity;
	const country = facts.billingCountry?.trim() || null;
	if (isEuConsumer({ capacity, billingCountry: country })) return { ok: false, reason: "eu_consumer" };
	// A price experiment decides nothing from a guess: both facts must be declared.
	if (experiment.touchesPrice && (capacity === null || country === null)) return { ok: false, reason: "buyer_undeclared" };
	// A consumer whose country is undeclared might be in the EU.
	if (capacity === "consumer" && country === null) return { ok: false, reason: "buyer_undeclared" };
	return { ok: true };
}

/** What an assignment answered. */
export type AssignResult =
	| { assigned: true; arm: string; grantId: string | null; existing: boolean }
	| { assigned: false; reason: IneligibleReason | "not_found" };

/**
 * Assigns `orgId` to experiment `experimentId` at `now`: its stored arm when it already has one,
 * otherwise the arm `bucketArm` decides, stored with the treatment's ledger grant (source
 * `experiment`, `source_ref` = `<key>:<arm>`) in one transaction. An ineligible organization is not
 * assigned, and nothing is written for it.
 */
export async function assignToExperiment(experimentId: string, orgId: string, now: Date): Promise<AssignResult> {
	return getServiceDb().transaction(async (tx): Promise<AssignResult> => {
		const [experiment] = await tx.select().from(entitlementExperiment).where(eq(entitlementExperiment.id, experimentId)).limit(1);
		if (!experiment) return { assigned: false, reason: "not_found" };

		const [existing] = await tx
			.select()
			.from(entitlementExperimentAssignment)
			.where(and(eq(entitlementExperimentAssignment.experimentId, experimentId), eq(entitlementExperimentAssignment.organizationId, orgId)))
			.limit(1);
		if (existing) return { assigned: true, arm: existing.arm, grantId: existing.grantId, existing: true };

		const [billing] = await tx
			.select({ plan: organizationBilling.plan, payerCapacity: organizationBilling.payerCapacity, billingCountry: organizationBilling.billingCountry })
			.from(organizationBilling)
			.where(eq(organizationBilling.organizationId, orgId))
			.limit(1);
		const facts: EligibilityFacts = {
			plan: billing?.plan ?? "community",
			payerCapacity: billing?.payerCapacity ?? null,
			billingCountry: billing?.billingCountry ?? null,
		};
		const allowed = eligibility(experiment, facts);
		if (!allowed.ok) return { assigned: false, reason: allowed.reason };

		const arm = bucketArm(experiment.key, experiment.salt, orgId, experiment.arms);
		let grantId: string | null = null;
		if (arm.treated) {
			const [grant] = await tx
				.insert(entitlementGrant)
				.values({
					organizationId: orgId,
					featureKey: experiment.featureKey,
					effect: experiment.effect,
					amount: experiment.amount,
					source: "experiment",
					sourceRef: `${experiment.key}:${arm.name}`,
					catalogLine: facts.plan,
					catalogVersion: currentPlanCatalogVersion(facts.plan).version,
					validFrom: now,
					reason: `Experiment ${experiment.key}, arm ${arm.name}`,
					createdBy: "system:entitlement-experiments",
					createdAt: now,
				})
				.returning({ id: entitlementGrant.id });
			grantId = grant.id;
		}
		const inserted = await tx
			.insert(entitlementExperimentAssignment)
			.values({ experimentId, organizationId: orgId, arm: arm.name, grantId, assignedAt: now })
			.onConflictDoNothing()
			.returning({ arm: entitlementExperimentAssignment.arm });
		// A concurrent assignment won the row: this transaction's grant must not stand beside it.
		if (inserted.length === 0) throw new Error("the organization was assigned concurrently; retry to read its arm");
		return { assigned: true, arm: arm.name, grantId, existing: false };
	});
}

/** Moves a draft experiment to running at `now`. Answers false when it was not a draft. */
export async function startExperiment(experimentId: string, now: Date): Promise<boolean> {
	const rows = await getServiceDb()
		.update(entitlementExperiment)
		.set({ state: "running", startedAt: now })
		.where(and(eq(entitlementExperiment.id, experimentId), eq(entitlementExperiment.state, "draft")))
		.returning({ id: entitlementExperiment.id });
	return rows.length === 1;
}

/**
 * Stops experiment `experimentId` at `now`, by `actor`: it assigns no one again, and every grant its
 * treatment wrote is revoked, so the organizations return to exactly their plan. Answers how many
 * grants were revoked, or null when the experiment was not running (or does not exist).
 */
export async function stopExperiment(experimentId: string, actor: string, now: Date): Promise<number | null> {
	return getServiceDb().transaction(async (tx) => {
		const [stopped] = await tx
			.update(entitlementExperiment)
			.set({ state: "stopped", stoppedAt: now })
			.where(and(eq(entitlementExperiment.id, experimentId), eq(entitlementExperiment.state, "running")))
			.returning({ key: entitlementExperiment.key });
		if (!stopped) return null;
		const revoked = await tx
			.update(entitlementGrant)
			.set({ revokedAt: now, revokedBy: actor, revokedReason: `Experiment ${stopped.key} stopped` })
			.where(
				and(
					eq(entitlementGrant.source, "experiment"),
					like(entitlementGrant.sourceRef, `${stopped.key}:%`),
					isNull(entitlementGrant.revokedAt),
				),
			)
			.returning({ id: entitlementGrant.id });
		return revoked.length;
	});
}
