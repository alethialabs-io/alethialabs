// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which features the entitlements ledger may change today: the switches whose EVERY reader in the
// console goes through the resolver (`getEntitlements(actor)` on the resolved scope, or
// `resolveEntitlements` through the enterprise seam). Which readers exist is a fact about core's code,
// so core states it, and the write path (./staff.ts) refuses a grant on any other feature. ee/'s
// composition keeps the same list (ee/src/entitlements/compose.ts `LEDGER_SWITCH_KEYS`) and its test
// fails when the two differ.
//
//   teams     `canOrgCreateTeams` and the teams pages;
//   alerting  the alert actions, the CLI alert and channel routes, the alerts page, the overview, and
//             the delivery gate (lib/alerts/plan-gate.ts);
//   byoRunners the runners page, and the job claim, which reads the same grants in SQL
//             (programmables.sql, org_byo_switched_off / org_byo_granted in lapsed_claim_verdict): a
//             staff switch-off stops the org's own runners claiming new jobs, and an enable keeps a
//             lapsed org's own runners past the wind-down.
//
// NOT routed (a switch that does not switch is worse than none): `managedPools` (nothing reads it), `organizations` (inviting is decided
// from the billing row by `canOrgInvite`, and the member list compares the plan's name), every limit
// (the job queue's priority and concurrency are decided in SQL from the plan, and the runner-minute
// meter must agree with the Stripe meter's free tier), the AI tier's features, and every PROTECTED
// feature, by rule.

import type { PlanSwitchKey, ProtectedFeatureKey } from "@repo/plan-catalog";

/** The switches a grant may change. */
export const LEDGER_SWITCH_KEYS = ["teams", "alerting", "byoRunners"] as const satisfies readonly Exclude<
	PlanSwitchKey,
	ProtectedFeatureKey
>[];

/** A switch a grant may change. */
export type LedgerSwitchKey = (typeof LEDGER_SWITCH_KEYS)[number];
