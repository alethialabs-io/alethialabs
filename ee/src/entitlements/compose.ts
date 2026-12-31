// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Composition: an organization's entitlements are its plan's baseline (./index `planEntitlements`, by
// catalog version) changed by the ledger grants in force for it (core's `entitlement_grant`, read
// through `CoreContext.plans.grants`). Pure: no clock of its own, no database.
//
// THE RULES, in the order they apply to one switch:
//
//  1. A switch the ledger does not route is the baseline, whatever any grant says. A switch is routed
//     only when EVERY reader of it goes through the resolver (`LEDGER_SWITCH_KEYS` says which, and
//     why the others are not), because a grant on a feature some reader decides from the plan's name
//     would be honoured in one place and ignored in another. A PROTECTED feature (sign-in,
//     offboarding, audit, access revocation) is never routed: the plan alone decides it.
//  2. A staff switch-off (`disable`, in an abuse or security incident) wins over the plan and over
//     every grant. It is the only way a grant takes something away.
//  3. Otherwise the switch is ON when the plan includes it, or when any grant in force enables it. An
//     experiment can only enable (the database refuses an experiment `disable`), so an experiment
//     never gives anyone less than their plan.
//
// A grant outside its window, or of the wrong kind for its feature (a limit raise on a switch), changes
// nothing and is reported as ignored, so a caller can surface it instead of it vanishing.
//
// Limits are not composed yet: every limit has a reader that decides from the billing row directly
// (`plan_priority` and `plan_max_concurrency` in SQL, the runner-minute meter, which must agree with
// the Stripe meter's free tier). They join here one by one as their readers move.
//
// Imports core TYPES only (erased at compile time), never core runtime.

import type { Entitlements } from "@/lib/authz/types";
import type { ProtectedFeatureKey } from "@/lib/billing/plan";
import type { EntitlementGrantSource } from "@/lib/db/schema/entitlement-grant";
import type { LedgerGrant } from "@/lib/entitlements/ledger";
import type { EntitlementSwitches } from "./versions";

/**
 * The switches a grant may change today. Each is a non-protected switch of {@link Entitlements} whose
 * every reader asks the resolver (`getEntitlements(actor)` on the resolved scope, or
 * `resolveEntitlements` through the enterprise seam):
 *   - teams     `canOrgCreateTeams` and the teams pages;
 *   - alerting  the alert actions, the CLI alert and channel routes, the alerts page, the overview,
 *               and the delivery gate (lib/alerts/plan-gate.ts);
 *   - byoRunners the runners page, and the job claim, which reads the same grants in SQL
 *               (programmables.sql, org_byo_switched_off / org_byo_granted in lapsed_claim_verdict):
 *               a staff switch-off stops the org's own runners claiming new jobs, and an enable keeps
 *               a lapsed org's own runners past the wind-down.
 *
 * NOT routed, with the reason (a switch that does not switch is worse than none):
 *   - `managedPools`: nothing reads it at all (the warm pools are operator infrastructure), so a
 *     grant on it would claim to change something it cannot;
 *   - `organizations`: inviting a member is decided from the billing row (`canOrgInvite`) and the
 *     member list compares the plan's name (lib/rpc/procedures/members.ts), so a grant would unlock
 *     the screens and not the invitation, and a switch-off would hide the screens and still admit one;
 *   - the protected switches (`PROTECTED_FEATURE_KEYS`): never, by rule.
 */
export const LEDGER_SWITCH_KEYS = ["teams", "alerting", "byoRunners"] as const satisfies readonly Exclude<
  keyof EntitlementSwitches,
  ProtectedFeatureKey
>[];

/** A switch the ledger may change. */
export type LedgerSwitchKey = (typeof LEDGER_SWITCH_KEYS)[number];

/** Whether `key` is a switch the ledger may change. */
export function isLedgerSwitchKey(key: string): key is LedgerSwitchKey {
  return LEDGER_SWITCH_KEYS.some((k) => k === key);
}

/** Where a composed value came from: the plan's baseline, or the grant that decided it. */
export interface ValueSource {
  readonly source: "plan" | EntitlementGrantSource;
  /** The grant that decided the value; null when the plan did. */
  readonly grantId: string | null;
}

/** Why a grant changed nothing. */
export type IgnoredReason =
  /** Its feature is not one the ledger routes (a protected feature, or one with a reader outside the resolver). */
  | "not_routed"
  /** Its effect does not fit its feature (a limit raise on a switch). */
  | "wrong_kind"
  /** A switch-off that is not staff's (the database refuses one; this is the second line). */
  | "not_staff"
  /** It is not in force at the instant composed (not started, or ended). */
  | "outside_window"
  /** It would only repeat what the plan already gives. */
  | "no_change";

/** One grant that changed nothing, and why. */
export interface IgnoredGrant {
  readonly grantId: string;
  readonly reason: IgnoredReason;
}

/** The entitlements after composition, with where each routed switch's value came from. */
export interface ComposedEntitlements {
  readonly entitlements: Entitlements;
  readonly sources: Readonly<Record<LedgerSwitchKey, ValueSource>>;
  readonly ignored: readonly IgnoredGrant[];
}

/** Whether `grant` is in force at `now`: started, and not yet ended. */
function inForce(grant: LedgerGrant, now: Date): boolean {
  if (grant.validFrom.getTime() > now.getTime()) return false;
  return grant.validUntil === null || grant.validUntil.getTime() > now.getTime();
}

/** The value and source of one routed switch, from its baseline and the grants in force on it. */
function composeSwitch(
  baseline: boolean,
  grants: readonly LedgerGrant[],
  ignore: (grantId: string, reason: IgnoredReason) => void,
): { value: boolean; source: ValueSource } {
  const disable = grants.find((g) => g.effect === "disable");
  if (disable) {
    for (const g of grants) if (g !== disable) ignore(g.id, "no_change");
    return { value: false, source: { source: disable.source, grantId: disable.id } };
  }
  if (baseline) {
    for (const g of grants) ignore(g.id, "no_change");
    return { value: true, source: { source: "plan", grantId: null } };
  }
  const [enable, ...rest] = grants;
  if (!enable) return { value: false, source: { source: "plan", grantId: null } };
  for (const g of rest) ignore(g.id, "no_change");
  return { value: true, source: { source: enable.source, grantId: enable.id } };
}

/**
 * The entitlements `baseline` (the plan's, or the community baseline when no plan is in force) changed
 * by `grants` at `now`, by the rules in this file's header. With no grant in force the answer is the
 * baseline itself, unchanged: the identity every caller relies on.
 *
 * `grants` must be the WHOLE ledger in force for the organization: a caller that could not read it
 * must not call this (a missing switch-off would leave on a feature staff turned off).
 */
export function composeEntitlements(
  baseline: Entitlements,
  grants: readonly LedgerGrant[],
  now: Date,
): ComposedEntitlements {
  const ignored: IgnoredGrant[] = [];
  const ignore = (grantId: string, reason: IgnoredReason) => ignored.push({ grantId, reason });

  const byKey = new Map<LedgerSwitchKey, LedgerGrant[]>();
  for (const grant of grants) {
    if (!inForce(grant, now)) ignore(grant.id, "outside_window");
    else if (!isLedgerSwitchKey(grant.featureKey)) ignore(grant.id, "not_routed");
    else if (grant.effect === "raise_limit") ignore(grant.id, "wrong_kind");
    else if (grant.effect === "disable" && grant.source !== "staff") ignore(grant.id, "not_staff");
    else byKey.set(grant.featureKey, [...(byKey.get(grant.featureKey) ?? []), grant]);
  }

  const teams = composeSwitch(baseline.teams, byKey.get("teams") ?? [], ignore);
  const byoRunners = composeSwitch(baseline.byoRunners, byKey.get("byoRunners") ?? [], ignore);
  const alerting = composeSwitch(baseline.alerting, byKey.get("alerting") ?? [], ignore);

  return {
    entitlements: {
      ...baseline,
      teams: teams.value,
      alerting: alerting.value,
      byoRunners: byoRunners.value,
    },
    sources: {
      teams: teams.source,
      alerting: alerting.source,
      byoRunners: byoRunners.source,
    },
    ignored,
  };
}
