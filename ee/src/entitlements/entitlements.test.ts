// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// #7974 — the plan ladder, moved from core's lib/billing/plan.ts into ee/. The inputs are core's
// REAL community baseline and plan allowances (pure helpers, reached through the `@` alias), so a
// case here also catches the ladder and core's metering disagreeing about a plan's allowances.
// Expected values are written out by hand, never derived from the module under test.

import { describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS, type OrgPlanStanding, type PlanQuotas, planQuotas } from "@/lib/billing/plan";
import type { BillingPlan } from "@/lib/db/schema/enums";
import { planEntitlements, resolveOrgEntitlements } from "./index";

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

describe("planEntitlements — the ladder", () => {
  it("community is the baseline: single-tenant, every capability off", () => {
    expect(planEntitlements("community", PLANS)).toEqual(COMMUNITY);
  });

  it("team adds organizations, alerting and bring-your-own runners, and the team allowances", () => {
    expect(planEntitlements("pro", PLANS)).toEqual(PRO);
  });

  it("enterprise grants every capability and the enterprise allowances", () => {
    expect(planEntitlements("enterprise", PLANS)).toEqual(ENTERPRISE);
  });

  it("carries no AI budget: AI is a standalone product, not a plan entitlement", () => {
    for (const plan of ["community", "pro", "enterprise"] as const) {
      expect("ai" in planEntitlements(plan, PLANS)).toBe(false);
    }
  });

  it("takes the baseline and the allowances from its inputs, not from a copy of its own", () => {
    const community: Entitlements = { ...COMMUNITY, quotas: { ...COMMUNITY.quotas, priorityLevel: 1 } };
    const quotas = vi.fn<(plan: BillingPlan, version?: string | null) => PlanQuotas>(() => ({
      ...COMMUNITY.quotas,
      includedRunnerMinutes: 7,
    }));
    expect(planEntitlements("community", { community, quotas })).toEqual({
      ...community,
      quotas: { ...COMMUNITY.quotas, includedRunnerMinutes: 7 },
    });
    expect(planEntitlements("pro", { community, quotas }).quotas.includedRunnerMinutes).toBe(7);
    expect(quotas).toHaveBeenCalledWith("pro", undefined);
    planEntitlements("enterprise", { community, quotas }, "1");
    expect(quotas).toHaveBeenCalledWith("enterprise", "1");
  });

  it("reads a named catalog version, and grants the baseline for a version it does not know", () => {
    expect(planEntitlements("pro", PLANS, "1")).toEqual(PRO);
    expect(planEntitlements("enterprise", PLANS, "1")).toEqual(ENTERPRISE);
    expect(planEntitlements("enterprise", PLANS, "999")).toBe(COMMUNITY_ENTITLEMENTS);
  });
});

describe("resolveOrgEntitlements — from the billing record's standing", () => {
  /** The ladder inputs with a billing read answering `standing`. */
  function withStanding(standing: OrgPlanStanding) {
    return { ...PLANS, standing: vi.fn<(orgId: string) => Promise<OrgPlanStanding>>(async () => standing) };
  }

  it("grants the plan while it is in force, reading the organization it was given", async () => {
    const inputs = withStanding({ plan: "enterprise", inForce: true });
    expect(await resolveOrgEntitlements("org_1", inputs)).toEqual(ENTERPRISE);
    expect(inputs.standing).toHaveBeenCalledWith("org_1");
    expect(await resolveOrgEntitlements("org_1", withStanding({ plan: "pro", inForce: true }))).toEqual(PRO);
  });

  it("answers the baseline when the plan is not in force (lapsed, canceled, or no record)", async () => {
    expect(await resolveOrgEntitlements("org_1", withStanding({ plan: "enterprise", inForce: false }))).toEqual(
      COMMUNITY,
    );
    expect(await resolveOrgEntitlements("org_1", withStanding({ plan: "community", inForce: false }))).toEqual(
      COMMUNITY,
    );
  });

  it("does not answer when the billing record cannot be read", async () => {
    const inputs = {
      ...PLANS,
      standing: async (): Promise<OrgPlanStanding> => {
        throw new Error("billing read failed");
      },
    };
    await expect(resolveOrgEntitlements("org_1", inputs)).rejects.toThrow("billing read failed");
  });
});
