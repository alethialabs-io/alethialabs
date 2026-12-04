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

/** The capability switches of {@link Entitlements}: everything but the metered allowances. */
type Switches = Omit<Entitlements, "quotas">;

/**
 * What the ladder composes a grant from: core's community baseline and its per-plan allowances
 * (`CoreContext.plans` without the billing read).
 */
export interface PlanLadderInputs {
  community: Entitlements;
  quotas: (plan: BillingPlan) => PlanQuotas;
}

/** The ladder inputs plus the billing read the per-organization resolution needs. */
export interface PlanResolutionInputs extends PlanLadderInputs {
  standing: (orgId: string) => Promise<OrgPlanStanding>;
}

/**
 * The Pro plan's switches over the community baseline: organizations (invite + collaborate),
 * alerting (policies and channels), bring-your-own runners, and requiring a second factor of the
 * organization's members (editions identity spec §9.3 Q35: "every team plan, Pro and up").
 */
const PRO_SWITCHES: Partial<Switches> = {
  organizations: true,
  alerting: true,
  byoRunners: true,
  requireSecondFactor: true,
};

/**
 * The enterprise plan's switches: every capability. Written out in full (not spread over the Pro
 * plan), so a new switch added to {@link Entitlements} is a type error here until it is decided.
 */
const ENTERPRISE_SWITCHES: Switches = {
  organizations: true,
  teams: true,
  sso: true, // OIDC + SAML via @better-auth/sso
  customRoles: true,
  activityExport: true,
  alerting: true,
  advancedAlerting: true, // PDP-sourced (authz.*) alerts
  byoRunners: true,
  managedPools: true,
  agentPolicy: true, // the governance toggles of ../agent-policy
  // The identity features (editions identity spec §9.3 Q35): each its own switch, all Enterprise
  // except `requireSecondFactor`, which the Pro plan already carries.
  enforcedSso: true,
  scim: true,
  groupMapping: true,
  auditStream: true,
  sessionPolicy: true,
  requireSecondFactor: true,
};

/**
 * The entitlements a plan grants while it is in force. Each tier is additive over the one below:
 *  - community  → the baseline (single-tenant: own projects only)
 *  - pro        → + organizations + alerting + bring-your-own runners + require a second factor
 *  - enterprise → every capability
 * The allowances are core's for the same plan. Any plan this does not name gets the baseline.
 * AI is not a plan entitlement: it is a standalone metered product with its own tier ladder.
 */
export function planEntitlements(plan: BillingPlan, inputs: PlanLadderInputs): Entitlements {
  switch (plan) {
    case "pro":
      return { ...inputs.community, ...PRO_SWITCHES, quotas: inputs.quotas(plan) };
    case "enterprise":
      return { ...inputs.community, ...ENTERPRISE_SWITCHES, quotas: inputs.quotas(plan) };
    default:
      return inputs.community;
  }
}

/**
 * An organization's entitlements from its billing record: its plan's grant while that plan is in
 * force (a live subscription on a grant that has not lapsed, as core's standing states it), the
 * community baseline otherwise — including an organization with no billing record. A failed
 * billing read rejects; it is never read as a grant.
 */
export async function resolveOrgEntitlements(
  orgId: string,
  inputs: PlanResolutionInputs,
): Promise<Entitlements> {
  const standing = await inputs.standing(orgId);
  return standing.inForce ? planEntitlements(standing.plan, inputs) : inputs.community;
}
