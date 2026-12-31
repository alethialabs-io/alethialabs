// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The entitlements ledger's composition (./compose) and the resolver that reads it (./index).
//
// THE GATE is the first block: with no grant in force, every organization resolves exactly what it
// resolved before the ledger existed, for every plan, every subscription status, both payment
// providers and an off-provider grant. The expected values are written out by hand (the ladder as it
// was sold on 2026-12-29), never derived from the module under test.

import { describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import {
  COMMUNITY_ENTITLEMENTS,
  type OrgPlanStanding,
  planQuotas,
  planStanding,
  type StandingFields,
} from "@/lib/billing/plan";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import { billingPlan, billingStatus, type BillingPlan, type BillingStatus } from "@/lib/db/schema/enums";
import type { LedgerGrant } from "@/lib/entitlements/ledger";
import { LEDGER_SWITCH_KEYS as CORE_LEDGER_SWITCH_KEYS } from "@/lib/entitlements/routed";
import { FEATURES, PLAN_SWITCH_KEYS, PROTECTED_FEATURE_KEYS } from "../../../packages/plan-catalog/src/index";
import { composeEntitlements, isLedgerSwitchKey, LEDGER_SWITCH_KEYS } from "./compose";
import { planEntitlements, resolveOrgComposition, resolveOrgEntitlements } from "./index";
import { PLAN_SWITCH_VERSIONS } from "./versions";

const NOW = new Date("2027-01-15T12:00:00.000Z");
const BEFORE = new Date("2027-01-01T00:00:00.000Z");
const AFTER = new Date("2027-02-01T00:00:00.000Z");

const PLANS = { community: COMMUNITY_ENTITLEMENTS, quotas: planQuotas };

/** Every switch off, with the community allowances. */
const COMMUNITY: Entitlements = {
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
  quotas: { maxConcurrentJobs: 2, priorityLevel: 0, includedRunnerMinutes: 200, activityRetentionDays: 7 },
};

const PRO: Entitlements = {
  ...COMMUNITY,
  organizations: true,
  alerting: true,
  byoRunners: true,
  requireSecondFactor: true,
  quotas: { maxConcurrentJobs: 8, priorityLevel: 10, includedRunnerMinutes: 500, activityRetentionDays: 30 },
};

const ENTERPRISE: Entitlements = {
  organizations: true,
  teams: true,
  sso: true,
  customRoles: true,
  activityExport: true,
  alerting: true,
  advancedAlerting: true,
  byoRunners: true,
  managedPools: true,
  agentPolicy: true,
  enforcedSso: true,
  scim: true,
  groupMapping: true,
  auditStream: true,
  sessionPolicy: true,
  requireSecondFactor: true,
  quotas: { maxConcurrentJobs: null, priorityLevel: 30, includedRunnerMinutes: 20_000, activityRetentionDays: 365 },
};

/** What each plan grants while in force, as sold on 2026-12-29. */
const LADDER: Record<BillingPlan, Entitlements> = { community: COMMUNITY, pro: PRO, enterprise: ENTERPRISE };

/** A grant in force over the whole test window unless the case says otherwise. */
function grant(over: Partial<LedgerGrant> & Pick<LedgerGrant, "featureKey" | "effect" | "source">): LedgerGrant {
  return {
    id: `g-${over.featureKey}-${over.effect}-${over.source}`,
    amount: null,
    incident: over.effect === "disable" ? "abuse" : null,
    validFrom: BEFORE,
    validUntil: null,
    ...over,
  };
}

/** The resolver's inputs with a billing read answering `standing` and a ledger read answering `grants`. */
function inputs(standing: OrgPlanStanding, grants: readonly LedgerGrant[] = []) {
  return {
    ...PLANS,
    standing: vi.fn(async (): Promise<OrgPlanStanding> => standing),
    grants: vi.fn(async (): Promise<readonly LedgerGrant[]> => grants),
  };
}

describe("the identity gate: no grant in force ⇒ exactly today's entitlements", () => {
  const providers: (BillingProviderId | null)[] = [null, "stripe", "paddle"];

  /** A billing row on `plan` at `status`, held by a provider subscription or an off-provider grant. */
  function row(plan: BillingPlan, status: BillingStatus, provider: BillingProviderId | null, manual: boolean): StandingFields {
    return {
      plan,
      status,
      billingProvider: provider,
      currentPeriodStart: null,
      currentPeriodEnd: manual ? AFTER : null,
      stripeSubscriptionId: !manual && provider !== "paddle" ? "sub_1" : null,
      paddleSubscriptionId: !manual && provider === "paddle" ? "sub_p1" : null,
    };
  }

  for (const plan of billingPlan.enumValues) {
    for (const status of billingStatus.enumValues) {
      for (const provider of providers) {
        for (const manual of [false, true]) {
          const live = status === "active" || status === "trialing";
          const expected = live ? LADDER[plan] : COMMUNITY;
          it(`${plan} · ${status} · ${provider ?? "no provider"} · ${manual ? "off-provider grant" : "subscription"} → ${live ? plan : "community"}`, async () => {
            const standing = planStanding(row(plan, status, provider, manual), NOW);
            expect(await resolveOrgEntitlements("org_1", inputs(standing), NOW)).toEqual(expected);
          });
        }
      }
    }
  }

  it("an organization with no billing record resolves the community baseline", async () => {
    expect(await resolveOrgEntitlements("org_1", inputs(planStanding(null, NOW)), NOW)).toEqual(COMMUNITY);
  });

  it("an off-provider grant past its term end resolves the community baseline", async () => {
    const lapsed = { ...row("enterprise", "active", null, true), currentPeriodEnd: BEFORE };
    expect(await resolveOrgEntitlements("org_1", inputs(planStanding(lapsed, NOW)), NOW)).toEqual(COMMUNITY);
  });

  it("composition returns every published version's baseline unchanged, and every source is the plan", () => {
    for (const plan of billingPlan.enumValues) {
      for (const { version } of PLAN_SWITCH_VERSIONS[plan]) {
        const baseline = planEntitlements(plan, PLANS, version);
        const composed = composeEntitlements(baseline, [], NOW);
        expect(composed.entitlements).toEqual(baseline);
        expect(composed.ignored).toEqual([]);
        for (const key of LEDGER_SWITCH_KEYS) expect(composed.sources[key]).toEqual({ source: "plan", grantId: null });
      }
    }
    expect(composeEntitlements(COMMUNITY_ENTITLEMENTS, [], NOW).entitlements).toEqual(COMMUNITY);
  });
});

describe("the routed switches", () => {
  it("are exactly teams, alerting and bring-your-own runners", () => {
    expect([...LEDGER_SWITCH_KEYS]).toEqual(["teams", "alerting", "byoRunners"]);
  });

  it("are the same list the console's write path accepts (lib/entitlements/routed.ts)", () => {
    expect([...LEDGER_SWITCH_KEYS]).toEqual([...CORE_LEDGER_SWITCH_KEYS]);
  });

  it("are registered, non-protected plan switches", () => {
    for (const key of LEDGER_SWITCH_KEYS) {
      expect(PLAN_SWITCH_KEYS).toContain(key);
      expect(FEATURES[key].protected).toBe(false);
      expect(FEATURES[key].kind).toBe("switch");
    }
  });

  it("include no protected feature, and none with a reader outside the resolver", () => {
    for (const key of PROTECTED_FEATURE_KEYS) expect(isLedgerSwitchKey(key)).toBe(false);
    expect(isLedgerSwitchKey("organizations")).toBe(false);
    // Nothing reads managedPools. byoRunners is routed: the job claim reads the same grants in SQL.
    expect(isLedgerSwitchKey("managedPools")).toBe(false);
    expect(isLedgerSwitchKey("byoRunners")).toBe(true);
    expect(isLedgerSwitchKey("runner.includedMinutes")).toBe(false);
  });
});

describe("composeEntitlements — grants", () => {
  it("a staff grant switches a routed feature on for a Hobby organization, and names itself", () => {
    const g = grant({ featureKey: "teams", effect: "enable", source: "staff" });
    const composed = composeEntitlements(COMMUNITY, [g], NOW);
    expect(composed.entitlements).toEqual({ ...COMMUNITY, teams: true });
    expect(composed.sources.teams).toEqual({ source: "staff", grantId: g.id });
    expect(composed.ignored).toEqual([]);
  });

  it("a contract grant and an experiment grant switch a feature on the same way", () => {
    const contract = grant({ featureKey: "teams", effect: "enable", source: "contract" });
    const experiment = grant({ featureKey: "alerting", effect: "enable", source: "experiment" });
    const composed = composeEntitlements(COMMUNITY, [contract, experiment], NOW);
    expect(composed.entitlements).toEqual({ ...COMMUNITY, teams: true, alerting: true });
    expect(composed.sources.teams).toEqual({ source: "contract", grantId: contract.id });
    expect(composed.sources.alerting).toEqual({ source: "experiment", grantId: experiment.id });
  });

  it("an enable the plan already gives changes nothing and is reported", () => {
    const g = grant({ featureKey: "alerting", effect: "enable", source: "experiment" });
    const composed = composeEntitlements(PRO, [g], NOW);
    expect(composed.entitlements).toEqual(PRO);
    expect(composed.sources.alerting).toEqual({ source: "plan", grantId: null });
    expect(composed.ignored).toEqual([{ grantId: g.id, reason: "no_change" }]);
  });

  it("the first of two enables decides the source, the second is reported", () => {
    const first = grant({ id: "g1", featureKey: "teams", effect: "enable", source: "contract" });
    const second = grant({ id: "g2", featureKey: "teams", effect: "enable", source: "staff" });
    const composed = composeEntitlements(PRO, [first, second], NOW);
    expect(composed.entitlements.teams).toBe(true);
    expect(composed.sources.teams).toEqual({ source: "contract", grantId: "g1" });
    expect(composed.ignored).toEqual([{ grantId: "g2", reason: "no_change" }]);
  });

  it("a staff switch-off wins over the plan", () => {
    const off = grant({ featureKey: "alerting", effect: "disable", source: "staff", incident: "security" });
    const composed = composeEntitlements(ENTERPRISE, [off], NOW);
    expect(composed.entitlements).toEqual({ ...ENTERPRISE, alerting: false });
    expect(composed.sources.alerting).toEqual({ source: "staff", grantId: off.id });
  });

  it("a staff switch-off wins over an enable on the same feature, whatever the order", () => {
    const on = grant({ id: "on", featureKey: "teams", effect: "enable", source: "contract" });
    const off = grant({ id: "off", featureKey: "teams", effect: "disable", source: "staff" });
    for (const order of [
      [on, off],
      [off, on],
    ]) {
      const composed = composeEntitlements(COMMUNITY, order, NOW);
      expect(composed.entitlements.teams).toBe(false);
      expect(composed.sources.teams).toEqual({ source: "staff", grantId: "off" });
      expect(composed.ignored).toEqual([{ grantId: "on", reason: "no_change" }]);
    }
  });

  it("a switch-off that is not staff's is ignored: an experiment never takes anything away", () => {
    const off = grant({ featureKey: "alerting", effect: "disable", source: "experiment" });
    const composed = composeEntitlements(PRO, [off], NOW);
    expect(composed.entitlements).toEqual(PRO);
    expect(composed.ignored).toEqual([{ grantId: off.id, reason: "not_staff" }]);
  });

  it("a grant on a protected feature changes nothing, on or off", () => {
    const sso = grant({ featureKey: "sso", effect: "enable", source: "staff" });
    const scim = grant({ featureKey: "scim", effect: "disable", source: "staff" });
    const secondFactor = grant({ featureKey: "requireSecondFactor", effect: "disable", source: "staff" });
    expect(composeEntitlements(COMMUNITY, [sso], NOW).entitlements).toEqual(COMMUNITY);
    const composed = composeEntitlements(ENTERPRISE, [scim, secondFactor], NOW);
    expect(composed.entitlements).toEqual(ENTERPRISE);
    expect(composed.ignored).toEqual([
      { grantId: scim.id, reason: "not_routed" },
      { grantId: secondFactor.id, reason: "not_routed" },
    ]);
  });

  it("a grant on a feature with a reader outside the resolver changes nothing", () => {
    const orgs = grant({ featureKey: "organizations", effect: "enable", source: "staff" });
    const minutes = grant({ featureKey: "runner.includedMinutes", effect: "raise_limit", source: "staff", amount: 10_000 });
    const composed = composeEntitlements(COMMUNITY, [orgs, minutes], NOW);
    expect(composed.entitlements).toEqual(COMMUNITY);
    expect(composed.ignored).toEqual([
      { grantId: orgs.id, reason: "not_routed" },
      { grantId: minutes.id, reason: "not_routed" },
    ]);
  });

  it("a limit raise on a switch changes nothing", () => {
    const g = grant({ featureKey: "teams", effect: "raise_limit", source: "staff", amount: 5 });
    const composed = composeEntitlements(COMMUNITY, [g], NOW);
    expect(composed.entitlements).toEqual(COMMUNITY);
    expect(composed.ignored).toEqual([{ grantId: g.id, reason: "wrong_kind" }]);
  });

  it("a grant not yet started, or already ended, changes nothing; the end is exclusive", () => {
    const future = grant({ id: "future", featureKey: "teams", effect: "enable", source: "staff", validFrom: AFTER });
    const ended = grant({ id: "ended", featureKey: "teams", effect: "enable", source: "staff", validUntil: BEFORE });
    const endsNow = grant({ id: "now", featureKey: "teams", effect: "enable", source: "staff", validUntil: NOW });
    const composed = composeEntitlements(COMMUNITY, [future, ended, endsNow], NOW);
    expect(composed.entitlements).toEqual(COMMUNITY);
    expect(composed.ignored.map((i) => i.reason)).toEqual(["outside_window", "outside_window", "outside_window"]);
  });

  it("a grant that starts exactly now is in force", () => {
    const g = grant({ featureKey: "teams", effect: "enable", source: "staff", validFrom: NOW, validUntil: AFTER });
    expect(composeEntitlements(COMMUNITY, [g], NOW).entitlements.teams).toBe(true);
  });

  it("never touches the allowances", () => {
    const grants = LEDGER_SWITCH_KEYS.map((featureKey) => grant({ featureKey, effect: "disable", source: "staff" }));
    expect(composeEntitlements(ENTERPRISE, grants, NOW).entitlements.quotas).toEqual(ENTERPRISE.quotas);
  });
});

describe("resolveOrgEntitlements — reads the ledger", () => {
  it("applies the organization's grants over its plan in force", async () => {
    const off = grant({ featureKey: "alerting", effect: "disable", source: "staff" });
    const on = grant({ featureKey: "teams", effect: "enable", source: "contract" });
    const i = inputs({ plan: "pro", inForce: true }, [off, on]);
    expect(await resolveOrgEntitlements("org_1", i, NOW)).toEqual({ ...PRO, alerting: false, teams: true });
    expect(i.grants).toHaveBeenCalledWith("org_1");
  });

  it("applies grants over the community baseline when no plan is in force", async () => {
    const on = grant({ featureKey: "alerting", effect: "enable", source: "staff" });
    const composed = await resolveOrgComposition("org_1", inputs({ plan: "pro", inForce: false }, [on]), NOW);
    expect(composed.entitlements).toEqual({ ...COMMUNITY, alerting: true });
    expect(composed.sources.alerting).toEqual({ source: "staff", grantId: on.id });
  });
});
