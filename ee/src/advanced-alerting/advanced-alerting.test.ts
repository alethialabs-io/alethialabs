// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// G7 (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md) for the advanced alerting port: every operation
// refuses when its organization lacks `advancedAlerting` and delivers nothing, and proceeds when it
// holds it. The same shape as ee/src/ports.test.ts, kept beside the module so the two port lanes
// in flight (#8027, #8087) and this one do not edit one shared table.
//
// The table is typed over `AdvancedAlertingPortOperation`, so an operation added to the port does
// not compile until it has a case here, and the cases are checked against the port the module
// BUILDS, so an operation the implementation grows without the interface is caught at run time.

import {
  ADVANCED_ALERTING_PORT_OPERATIONS,
  type AdvancedAlertingPort,
  type AdvancedAlertingPortContext,
  type AdvancedAlertingPortOperation,
  type PortResult,
  type SecurityAlert,
  type SecurityAlertOutcome,
} from "@alethia/enterprise-api";
import { describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import {
  ADVANCED_ALERTING_CAPABILITY,
  ADVANCED_ALERTING_NOT_ENTITLED_MESSAGE,
  type AdvancedAlertingPortDeps,
  advancedAlertingPort,
} from "./index";

const ORG = "22222222-2222-4222-8222-222222222222";
const OTHER_ORG = "33333333-3333-4333-8333-333333333333";

/** Every switch off; the cases turn `advancedAlerting` on for the organizations they name. */
const NO_PLAN: Entitlements = {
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
  quotas: {
    maxConcurrentJobs: 2,
    priorityLevel: 0,
    includedRunnerMinutes: 200,
    activityRetentionDays: 7,
  },
};

/** The port's dependencies. `entitled` lists the organizations that hold `advancedAlerting`. */
function deps(entitled: string[]) {
  const resolveEntitlements = vi.fn(
    async (orgId: string): Promise<Entitlements> => ({
      ...NO_PLAN,
      advancedAlerting: entitled.includes(orgId),
    }),
  );
  const d: AdvancedAlertingPortDeps = { resolveEntitlements };
  return { deps: d, resolveEntitlements };
}

/**
 * A context over core's catalog shape. `matching` is what `matches` answers; `deliver` answers
 * one delivery per call.
 */
function context(matching = true) {
  const matches = vi.fn(async (_alert: SecurityAlert) => matching);
  const deliver = vi.fn(async (_alert: SecurityAlert) => 1);
  const ctx: AdvancedAlertingPortContext = {
    catalog: {
      decisionKey: (resourceType, action, allowed) =>
        `authz.${resourceType}.${action}.${allowed ? "allowed" : "denied"}`,
      isSecurityKey: (key) => key.startsWith("authz."),
      label: (key) => `label of ${key}`,
    },
    matches,
    deliver,
  };
  return { ctx, matches, deliver };
}

/** How one operation is called, for the organization `orgId`. */
type Call = (
  port: AdvancedAlertingPort,
  ctx: AdvancedAlertingPortContext,
  orgId: string,
) => Promise<PortResult<SecurityAlertOutcome>>;

/** One case per port operation. Typed over every operation: a missing one does not compile. */
const CASES: { readonly [K in AdvancedAlertingPortOperation]: Call } = {
  securityEvent: (port, ctx, orgId) =>
    port.securityEvent(
      { organizationId: orgId, eventKey: "authz.grant.assign", fields: { title: "Grant added" } },
      ctx,
    ),
  decision: (port, ctx, orgId) =>
    port.decision(
      {
        organizationId: orgId,
        actorId: "u-1",
        action: "destroy",
        resourceType: "project",
        resourceId: "p-1",
        allowed: false,
      },
      ctx,
    ),
};

/**
 * Whether `operation` of `port`, called for {@link ORG} (which the port's resolver does not
 * entitle), answers exactly the `advancedAlerting` refusal and delivers nothing.
 */
async function refusesWithoutEntitlement(
  port: AdvancedAlertingPort,
  operation: AdvancedAlertingPortOperation,
): Promise<boolean> {
  const { ctx, deliver } = context();
  const result = await CASES[operation](port, ctx, ORG);
  const refused =
    !result.ok &&
    result.refusal.reason === "not-entitled" &&
    result.refusal.capability === ADVANCED_ALERTING_CAPABILITY &&
    result.refusal.message === ADVANCED_ALERTING_NOT_ENTITLED_MESSAGE;
  return refused && deliver.mock.calls.length === 0;
}

describe("the advanced alerting port's operations", () => {
  it("are exactly the operations the protocol lists, and the table covers each", () => {
    const built = Object.keys(advancedAlertingPort(deps([]).deps)).sort();
    expect(built).toEqual([...ADVANCED_ALERTING_PORT_OPERATIONS].sort());
    expect(Object.keys(CASES).sort()).toEqual(built);
  });

  it.each([...ADVANCED_ALERTING_PORT_OPERATIONS])(
    "%s refuses when the organization lacks `advancedAlerting`, and delivers nothing",
    async (operation) => {
      expect(await refusesWithoutEntitlement(advancedAlertingPort(deps([OTHER_ORG]).deps), operation)).toBe(true);
    },
  );

  it("the refusal check fails on an operation that is not gated", async () => {
    // A port whose `securityEvent` never asks: the check the table runs must catch it.
    const gated = advancedAlertingPort(deps([OTHER_ORG]).deps);
    const ungated: AdvancedAlertingPort = {
      ...gated,
      securityEvent: async (input, ctx) => ({ ok: true, value: { deliveries: await ctx.deliver(input) } }),
    };
    expect(await refusesWithoutEntitlement(ungated, "securityEvent")).toBe(false);
    expect(await refusesWithoutEntitlement(ungated, "decision")).toBe(true);
  });

  it.each([...ADVANCED_ALERTING_PORT_OPERATIONS])(
    "%s proceeds when the organization holds `advancedAlerting`, delivering once for it",
    async (operation) => {
      const { ctx, deliver } = context();
      const { deps: d, resolveEntitlements } = deps([ORG]);
      const result = await CASES[operation](advancedAlertingPort(d), ctx, ORG);
      expect(result).toEqual({ ok: true, value: { deliveries: 1 } });
      expect(resolveEntitlements).toHaveBeenCalledWith(ORG);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0]?.[0]?.organizationId).toBe(ORG);
    },
  );

  it.each([...ADVANCED_ALERTING_PORT_OPERATIONS])(
    "%s reads no entitlement and delivers nothing when no rule would deliver the alert",
    async (operation) => {
      const { ctx, matches, deliver } = context(false);
      const { deps: d, resolveEntitlements } = deps([ORG]);
      const result = await CASES[operation](advancedAlertingPort(d), ctx, ORG);
      expect(result).toEqual({ ok: true, value: { deliveries: 0 } });
      expect(matches).toHaveBeenCalledTimes(1);
      expect(resolveEntitlements).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    },
  );

  it.each([...ADVANCED_ALERTING_PORT_OPERATIONS])(
    "%s refuses an alert that names no organization",
    async (operation) => {
      const { ctx, deliver } = context();
      const result = await CASES[operation](advancedAlertingPort(deps([""]).deps), ctx, "");
      expect(result).toMatchObject({ ok: false, refusal: { reason: "not-entitled" } });
      expect(deliver).not.toHaveBeenCalled();
    },
  );
});

describe("the alert the port builds", () => {
  it("builds a denial as a warning, titled from the catalog label, with the decision's fields", async () => {
    const { ctx, deliver } = context();
    await CASES.decision(advancedAlertingPort(deps([ORG]).deps), ctx, ORG);
    expect(deliver).toHaveBeenCalledWith({
      organizationId: ORG,
      eventKey: "authz.project.destroy.denied",
      fields: {
        title: "Denied: label of authz.project.destroy.denied",
        severity: "warning",
        actor_id: "u-1",
        action: "destroy",
        resource_type: "project",
        resource_id: "p-1",
      },
    });
  });

  it("builds an allow as information", async () => {
    const { ctx, deliver } = context();
    await advancedAlertingPort(deps([ORG]).deps).decision(
      { organizationId: ORG, actorId: "u-1", action: "edit", resourceType: "org", allowed: true },
      ctx,
    );
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      eventKey: "authz.org.edit.allowed",
      fields: { title: "Allowed: label of authz.org.edit.allowed", severity: "info", resource_id: undefined },
    });
  });

  it("asks `matches` about the alert it built, before it reads an entitlement", async () => {
    const order: string[] = [];
    const { ctx, matches } = context();
    matches.mockImplementation(async () => {
      order.push("matches");
      return true;
    });
    const d: AdvancedAlertingPortDeps = {
      resolveEntitlements: async (orgId) => {
        order.push("entitlement");
        return { ...NO_PLAN, advancedAlerting: orgId === ORG };
      },
    };
    await CASES.decision(advancedAlertingPort(d), ctx, ORG);
    expect(order).toEqual(["matches", "entitlement"]);
    expect(matches.mock.calls[0]?.[0]?.eventKey).toBe("authz.project.destroy.denied");
  });

  it("passes a raised security event through unchanged", async () => {
    const { ctx, deliver } = context();
    const alert: SecurityAlert = {
      organizationId: ORG,
      eventKey: "authz.sso.edit",
      fields: { title: "SSO provider updated", severity: "warning", actor_id: "u-1" },
    };
    await advancedAlertingPort(deps([ORG]).deps).securityEvent(alert, ctx);
    expect(deliver).toHaveBeenCalledWith(alert);
  });

  it("throws on an event key that is not a security key, before anything else", async () => {
    const { ctx, matches, deliver } = context();
    await expect(
      advancedAlertingPort(deps([ORG]).deps).securityEvent(
        { organizationId: ORG, eventKey: "system.deploy.failed", fields: { title: "x" } },
        ctx,
      ),
    ).rejects.toThrow(/not a security event key/);
    expect(matches).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});
