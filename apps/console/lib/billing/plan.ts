// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What core knows about a plan, and nothing that decides what a plan unlocks.
//
// WHICH capability switches a plan turns on (the plan ladder) is an entitlement decision, so it
// lives in ee/ (ee/src/entitlements/, per docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md, decision 4),
// and the console reaches it only through the enterprise seam (`getEnterprise()?.resolveEntitlements`).
// Core keeps three things here:
//   - the community baseline, which is what every organization holds when no enterprise module is
//     loaded, and what the ee/ resolver answers for an organization with no plan in force;
//   - each plan's metered allowances (`planQuotas`), which core's own hosted metering reads (the
//     usage guard, the usage meter, the overage sweep) and which ee/ composes into its grant. The
//     figures are the plan's catalog version in `@repo/plan-catalog` (`PLAN_CATALOG_VERSIONS`), so a
//     version keeps its allowances after a newer one goes on sale;
//   - the billing-record lifecycle (is the subscription live, has a manual grant lapsed), which
//     is a fact about the billing row, read by core's billing code as much as by ee/.

import { type PlanLimits, planCatalogVersion } from "@repo/plan-catalog";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import type { Entitlements } from "@/lib/authz/types";

/** Community baseline — every enterprise feature off. The implicit plan. */
export const COMMUNITY_ENTITLEMENTS: Entitlements = {
	organizations: false,
	teams: false,
	sso: false,
	customRoles: false,
	activityExport: false,
	alerting: false,
	advancedAlerting: false,
	byoRunners: false,
	managedPools: false,
	agentPolicy: false,
	enforcedSso: false,
	scim: false,
	groupMapping: false,
	auditStream: false,
	sessionPolicy: false,
	requireSecondFactor: false,
	quotas: quotasOf(communityLimits()),
};

/** A plan's metered allowances: the quota half of {@link Entitlements}. */
export type PlanQuotas = Entitlements["quotas"];

/** The organization-plan switch keys of the feature registry, for ee/'s per-version switch tables. */
export type { PlanSwitchKey } from "@repo/plan-catalog";

/** The registry's feature keys and the protected ones, for ee/'s ledger composition. */
export type { FeatureKey, ProtectedFeatureKey } from "@repo/plan-catalog";

/** The quota half of {@link Entitlements} from a catalog version's limits. */
function quotasOf(limits: PlanLimits): PlanQuotas {
	return {
		maxConcurrentJobs: limits["jobs.maxConcurrent"],
		priorityLevel: limits["jobs.priority"],
		includedRunnerMinutes: limits["runner.includedMinutes"],
		activityRetentionDays: limits["activity.retentionDays"],
	};
}

/** The Hobby (community) line's limits on sale now: the baseline every organization starts from. */
function communityLimits(): PlanLimits {
	const terms = planCatalogVersion("community");
	if (!terms) throw new Error("The plan catalog has no community version.");
	return terms.limits;
}

/**
 * The metered allowances a plan includes while it is in force: concurrency, queue priority, the
 * included managed-runner minutes and the activity retention. Read by core's hosted metering and
 * composed by the ee/ plan ladder into the entitlements it grants; it decides no capability switch.
 *
 * The figures are the plan's catalog `version` (`@repo/plan-catalog`), or the version on sale now
 * when none is given — nothing records a subscription's version yet, and each line has one version.
 * A version the catalog does not know can only come from a newer build (a deploy rolled back past it):
 * it answers the newest version this build knows for the SAME plan, never a lower plan's allowances.
 * The ee/ ladder reports it (`plans.unknownVersion`).
 */
export function planQuotas(plan: BillingPlan, version?: string | null): PlanQuotas {
	const terms = planCatalogVersion(plan, version) ?? planCatalogVersion(plan);
	return terms ? quotasOf(terms.limits) : COMMUNITY_ENTITLEMENTS.quotas;
}

/** A subscription only grants its plan's paid entitlements while live. */
export function isBillingActive(status: BillingStatus): boolean {
	return status === "active" || status === "trialing";
}

/** How long a merchant-of-record subscription keeps its plan after a renewal payment fails (O8). */
export const PAST_DUE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** The billing-row columns {@link entitlementStatus} reads. */
export interface GraceFields {
	status: BillingStatus;
	billingProvider: BillingProviderId | null;
	currentPeriodStart: Date | null;
}

/**
 * The status entitlements are decided from: the stored status, except that a PADDLE subscription
 * that is `past_due` reads as `active` for {@link PAST_DUE_GRACE_MS} from the start of the period
 * whose renewal failed (Paddle advances `current_billing_period` when it bills the renewal), then
 * drops. Stripe rows (`billing_provider` NULL or `stripe`) are unchanged: `past_due` grants nothing
 * there, as before. No period start → no grace (fail closed).
 */
export function entitlementStatus(row: GraceFields, now: Date = new Date()): BillingStatus {
	if (row.status !== "past_due" || row.billingProvider !== "paddle" || !row.currentPeriodStart) return row.status;
	return now.getTime() - row.currentPeriodStart.getTime() < PAST_DUE_GRACE_MS ? "active" : "past_due";
}

/** The billing-row columns naming the ORG-PLAN subscription, one per payment provider. */
export interface PlanSubscriptionIds {
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
}

/** The billing-row columns naming the standalone AI subscription, one per payment provider. */
export interface AiSubscriptionIds {
	aiStripeSubscriptionId: string | null;
	aiPaddleSubscriptionId: string | null;
}

/**
 * Whether the org-plan slot is backed by a provider subscription (Stripe or Paddle) — a provider's
 * webhook maintains its status and renewal date, so nothing local may lapse it.
 */
export function hasPlanSubscription(row: PlanSubscriptionIds): boolean {
	return row.stripeSubscriptionId != null || row.paddleSubscriptionId != null;
}

/** Whether the standalone AI slot is backed by a provider subscription (Stripe or Paddle). */
export function hasAiSubscription(row: AiSubscriptionIds): boolean {
	return row.aiStripeSubscriptionId != null || row.aiPaddleSubscriptionId != null;
}

/**
 * Whether the row holds ANY provider subscription — any of the four subscription id columns (plan or
 * AI, Stripe or Paddle). A grant decision about ONE slot must ask that slot's helper instead
 * (`hasPlanSubscription` / `hasAiSubscription`): an AI subscription does not maintain the plan's
 * `currentPeriodEnd`, so reading it as "the plan is provider-backed" would let an off-provider plan
 * grant on the same row run forever.
 */
export function hasProviderSubscription(row: PlanSubscriptionIds & AiSubscriptionIds): boolean {
	return hasPlanSubscription(row) || hasAiSubscription(row);
}

/**
 * True when a manual / off-provider grant has lapsed — the off-provider analogue of a
 * non-renewed subscription. Enterprise is invoiced off-Stripe and marked paid directly
 * (scripts/set-org-plan.mjs / the platform operator plane), writing `currentPeriodEnd`
 * to the contract's term end. Nothing else reads that column, so without this check such
 * a grant would stay paid forever. Scoped to grants with NO plan subscription at any provider
 * (`hasPlanSubscription`: Stripe or Paddle) so a real paying customer — whose renewal date the
 * provider's webhook maintains — is never affected (a late renewal webhook must never flicker a
 * paying customer down to community mid-cycle). An open-ended grant (`currentPeriodEnd` null)
 * never lapses.
 */
export function isManualGrantExpired(
	billing: PlanSubscriptionIds & { currentPeriodEnd: Date | null },
	now: Date = new Date(),
): boolean {
	return (
		!hasPlanSubscription(billing) &&
		billing.currentPeriodEnd != null &&
		billing.currentPeriodEnd.getTime() < now.getTime()
	);
}

/**
 * THE PLAN THIS ORGANIZATION IS ON, AS A PERSON WOULD NAME IT — the one answer the plan card on
 * Billing and the org switcher's chip both show (page look 31 Dec: during past due the card said
 * "Pro · Past due" while the chip said HOBBY; the approved mockup keeps both on Pro).
 *
 * The record's plan while it is held — `active`, `trialing`, or `past_due` (a payment failed; the
 * plan is still the one being paid for, and the card adds "Past due") — else Hobby (`community`): no
 * record, a canceled or never-completed subscription, or an off-provider grant past its end.
 *
 * NAMING ONLY. What the organization may DO is {@link planStanding} — the entitlement answer, which
 * grants nothing during a Stripe past due — and this function changes none of it.
 */
export function namedPlan(row: StandingFields | null, now: Date = new Date()): BillingPlan {
	if (!row || isManualGrantExpired(row, now)) return "community";
	const status = entitlementStatus(row, now);
	return isBillingActive(status) || status === "past_due" ? row.plan : "community";
}

/**
 * The allowances a billing record's plan meters against: the plan's while its subscription is live,
 * the community baseline's otherwise. The same in-force rule the ee/ ladder applies to the switches.
 */
export function resolvePlanQuotas(plan: BillingPlan, status: BillingStatus): PlanQuotas {
	return isBillingActive(status) ? planQuotas(plan) : COMMUNITY_ENTITLEMENTS.quotas;
}

/**
 * An organization's plan as its billing record states it, and whether that plan is in force: a
 * live subscription (after the Paddle past-due grace, {@link entitlementStatus}) on a grant that
 * has not lapsed ({@link isManualGrantExpired}). It is a fact about the billing row, not a grant:
 * what an in-force plan unlocks is the ee/ ladder's decision.
 */
export interface OrgPlanStanding {
	plan: BillingPlan;
	inForce: boolean;
}

/** The billing-row columns {@link planStanding} reads. */
export type StandingFields = GraceFields &
	PlanSubscriptionIds & { plan: BillingPlan; currentPeriodEnd: Date | null };

/**
 * A billing record's {@link OrgPlanStanding} at `now`. No record is the community plan, not in
 * force. An off-provider grant past its term end is not in force (fail closed), and neither is a
 * subscription that is not live.
 */
export function planStanding(row: StandingFields | null, now: Date = new Date()): OrgPlanStanding {
	if (!row) return { plan: "community", inForce: false };
	if (isManualGrantExpired(row, now)) return { plan: row.plan, inForce: false };
	return { plan: row.plan, inForce: isBillingActive(entitlementStatus(row, now)) };
}
