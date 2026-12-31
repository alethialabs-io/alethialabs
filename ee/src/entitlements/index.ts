// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The plan ladder: which capability switches each plan turns on, and the per-organization
// resolution from a billing record. It decides who is entitled to a paid capability, so it lives
// in ee/ (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md, decision 4). It is the ONE source of the
// enterprise grant: the plan an organization pays for and the instance licence that names no
// entitlements both grant `planEntitlements("enterprise", …)`.
//
// Core keeps the community baseline, each plan's metered allowances (`planQuotas`, which core's
// hosted metering reads) and the billing-row facts (`getOrgPlanStanding`). They arrive through
// `CoreContext.plans`, so this module imports only core TYPES (erased at compile time), never core
// runtime.

import type { Entitlements } from "@/lib/authz/types";
import type { OrgPlanStanding, PlanQuotas } from "@/lib/billing/plan";
import type { BillingPlan } from "@/lib/db/schema/enums";
import type { LedgerGrant } from "@/lib/entitlements/ledger";
import { type ComposedEntitlements, composeEntitlements } from "./compose";
import { entitlementSwitches, planSwitches, type ResolvedPlanSwitches, UnknownPlanError } from "./versions";

/**
 * What the ladder composes a grant from: core's community baseline and its per-plan allowances
 * (`CoreContext.plans` without the billing read).
 */
export interface PlanLadderInputs {
  community: Entitlements;
  quotas: (plan: BillingPlan, version?: string | null) => PlanQuotas;
  /**
   * Called when a billing record names a catalog version this build does not know (a deploy rolled
   * back past the build that wrote it). Core raises the operator alert; the grant itself is the newest
   * version this build knows for the same plan.
   */
  unknownVersion?: (plan: BillingPlan, version: string) => void;
  /**
   * Called when a billing record names a plan that is not a catalog line; the resolution then throws
   * {@link UnknownPlanError}, so the request fails and nothing is granted.
   */
  unknownPlan?: (plan: string) => void;
}

/** The ladder inputs plus the two reads the per-organization resolution needs. */
export interface PlanResolutionInputs extends PlanLadderInputs {
  standing: (orgId: string) => Promise<OrgPlanStanding>;
  /**
   * The ledger grants in force for the organization now (core's `readLiveGrants`). Required, not
   * optional: a resolver wired without it would silently ignore a staff switch-off.
   */
  grants: (orgId: string) => Promise<readonly LedgerGrant[]>;
}

/**
 * The entitlements a plan grants while it is in force, at its catalog `version` (the version on sale
 * now when none is given). The switches are the version's table in ./versions.ts; each tier is
 * additive over the one below:
 *  - community  → the baseline (single-tenant: own projects only)
 *  - pro        → + organizations + alerting + bring-your-own runners + require a second factor
 *  - enterprise → every capability
 * The allowances are core's for the same plan and version. A version this build does not know grants
 * the newest version this build knows for the SAME plan and reports it (`inputs.unknownVersion`): it is
 * never read as a lower plan, because that would switch off the organization's security controls. AI
 * is not a plan entitlement: it is a standalone metered product with its own tier ladder.
 */
export function planEntitlements(
  plan: BillingPlan,
  inputs: PlanLadderInputs,
  version?: string | null,
): Entitlements {
  let resolved: ResolvedPlanSwitches;
  try {
    resolved = planSwitches(plan, version);
  } catch (error) {
    if (error instanceof UnknownPlanError) inputs.unknownPlan?.(error.plan);
    throw error;
  }
  if (!resolved.known && version != null) inputs.unknownVersion?.(plan, version);
  return {
    ...inputs.community,
    ...entitlementSwitches(resolved.switches),
    quotas: inputs.quotas(plan, resolved.version),
  };
}

/**
 * An organization's entitlements: its plan's grant while that plan is in force (a live subscription
 * on a grant that has not lapsed, as core's standing states it), the community baseline otherwise —
 * including an organization with no billing record — composed with the ledger grants in force for it
 * (./compose). With no grant in force the answer is exactly the baseline.
 *
 * Fails closed: a failed billing read or a failed ledger read rejects the whole resolution. It is never
 * read as a grant, and the ledger is never skipped, because a skipped switch-off is a feature left on.
 */
export async function resolveOrgEntitlements(
  orgId: string,
  inputs: PlanResolutionInputs,
  now: Date = new Date(),
): Promise<Entitlements> {
  return (await resolveOrgComposition(orgId, inputs, now)).entitlements;
}

/** {@link resolveOrgEntitlements} with where each ledger-routed switch's value came from. */
export async function resolveOrgComposition(
  orgId: string,
  inputs: PlanResolutionInputs,
  now: Date = new Date(),
): Promise<ComposedEntitlements> {
  const [standing, grants] = await Promise.all([inputs.standing(orgId), inputs.grants(orgId)]);
  const baseline = standing.inForce ? planEntitlements(standing.plan, inputs) : inputs.community;
  return composeEntitlements(baseline, grants, now);
}
