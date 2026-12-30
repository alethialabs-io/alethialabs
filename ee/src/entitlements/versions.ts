// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Which capability switches each organization-plan VERSION turns on. The version ids are the ones
// `@repo/plan-catalog` publishes (`PLAN_CATALOG_VERSIONS`), which holds the same versions' prices and
// limits; this half is here because deciding what a plan unlocks is ee/'s
// (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md, decision 4).
//
// APPEND-ONLY, like the catalog: a published version is what someone bought, so it is never edited.
// A change to what a plan unlocks is a new version, published in the catalog and here together.
// `plan-comparisons.test.ts` restates each published table by hand and checks the version ids match
// the catalog's.
//
// Every table is written out in full over every registered plan switch (`PLAN_SWITCH_KEYS`), so a
// switch added to the registry is a type error here until each version decides it.
//
// Imports core TYPES only (erased at compile time), never core runtime.

import type { Entitlements } from "@/lib/authz/types";
import type { PlanSwitchKey } from "@/lib/billing/plan";
import type { BillingPlan } from "@/lib/db/schema/enums";

/** Every registered organization-plan switch, on or off. */
export type PlanSwitches = Readonly<Record<PlanSwitchKey, boolean>>;

/** One published version of a plan's switches. */
export interface PlanSwitchVersion {
  readonly version: string;
  readonly switches: PlanSwitches;
}

/** Hobby, version 1: every capability off. */
const COMMUNITY_V1: PlanSwitches = {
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
  "runner.overage": false,
  "jobs.unlimitedDaily": false,
  "scans.unlimitedDaily": false,
  "git.rescanOnPush": false,
};

/**
 * Pro, version 1: organizations (invite + collaborate), alerting (policies and channels),
 * bring-your-own runners, requiring a second factor of the organization's members (editions identity
 * spec §9.3 Q35: "every team plan, Pro and up"), and the metering of a paid plan: billed overage, no
 * daily job or scan cap, re-scan on push.
 */
const PRO_V1: PlanSwitches = {
  ...COMMUNITY_V1,
  organizations: true,
  alerting: true,
  byoRunners: true,
  requireSecondFactor: true,
  "runner.overage": true,
  "jobs.unlimitedDaily": true,
  "scans.unlimitedDaily": true,
  "git.rescanOnPush": true,
};

/** Enterprise, version 1: every capability. Written out in full, not spread over Pro. */
const ENTERPRISE_V1: PlanSwitches = {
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
  enforcedSso: true,
  scim: true,
  groupMapping: true,
  auditStream: true,
  sessionPolicy: true,
  requireSecondFactor: true,
  "runner.overage": true,
  "jobs.unlimitedDaily": true,
  "scans.unlimitedDaily": true,
  "git.rescanOnPush": true,
};

/** Every published version of each plan's switches, oldest first. The last entry is on sale now. */
export const PLAN_SWITCH_VERSIONS: {
  readonly [P in BillingPlan]: readonly [PlanSwitchVersion, ...PlanSwitchVersion[]];
} = {
  community: [{ version: "1", switches: COMMUNITY_V1 }],
  pro: [{ version: "1", switches: PRO_V1 }],
  enterprise: [{ version: "1", switches: ENTERPRISE_V1 }],
};

/**
 * A plan name with no switch table. The billing_plan column rules it out; a value that slipped past it
 * answers this named error, so the request fails and nothing is granted.
 */
export class UnknownPlanError extends Error {
  /** The name that is not a plan. */
  readonly plan: string;
  constructor(plan: string) {
    super(`"${plan}" is not a billing plan.`);
    this.name = "UnknownPlanError";
    this.plan = plan;
  }
}

/** A plan's switch table as resolved for one version. */
export interface ResolvedPlanSwitches {
  readonly switches: PlanSwitches;
  /** The version whose table this is: the one asked for, or the newest this build knows. */
  readonly version: string;
  /** False when the version asked for is one this build does not know. */
  readonly known: boolean;
}

/**
 * A plan's switches at `version`, or at the version on sale now when none is given (nothing records
 * a subscription's version yet, and each plan has one version).
 *
 * A version this build does not know can only have been written by a newer build (a deploy rolled back
 * past it). It answers the NEWEST version this build knows FOR THE SAME PLAN, with `known: false` so the
 * caller raises an alert. It never answers a lower plan: dropping an Enterprise organization to Hobby
 * would switch off its security controls (`agentPolicy`, `enforcedSso`, …) until the roll-forward.
 * The newest known table can be MORE generous than the unknown version (say that version removed a
 * paid feature): generous rather than unsafe, and the alert asks for the roll-forward.
 *
 * A plan with no switch table throws {@link UnknownPlanError}.
 */
export function planSwitches(plan: BillingPlan, version?: string | null): ResolvedPlanSwitches {
  const versions: (typeof PLAN_SWITCH_VERSIONS)[BillingPlan] | undefined = PLAN_SWITCH_VERSIONS[plan];
  // A plan name outside the enum (it cannot pass the billing_plan column) is a named error, never a grant.
  if (!versions) throw new UnknownPlanError(String(plan));
  const newest = versions.at(-1) ?? versions[0];
  if (version == null) return { switches: newest.switches, version: newest.version, known: true };
  const match = versions.find((v) => v.version === version);
  if (match) return { switches: match.switches, version: match.version, known: true };
  return { switches: newest.switches, version: newest.version, known: false };
}

/** The capability switches of {@link Entitlements}: everything but the metered allowances. */
export type EntitlementSwitches = Omit<Entitlements, "quotas">;

/**
 * The {@link Entitlements} switches out of a version's switch table. Written field by field: a switch
 * added to `Entitlements` without a registry key, or left out here, does not compile.
 */
export function entitlementSwitches(t: PlanSwitches): EntitlementSwitches {
  return {
    organizations: t.organizations,
    teams: t.teams,
    sso: t.sso,
    customRoles: t.customRoles,
    activityExport: t.activityExport,
    alerting: t.alerting,
    advancedAlerting: t.advancedAlerting,
    byoRunners: t.byoRunners,
    managedPools: t.managedPools,
    agentPolicy: t.agentPolicy,
    enforcedSso: t.enforcedSso,
    scim: t.scim,
    groupMapping: t.groupMapping,
    auditStream: t.auditStream,
    sessionPolicy: t.sessionPolicy,
    requireSecondFactor: t.requireSecondFactor,
  };
}
