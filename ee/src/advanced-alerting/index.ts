// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The advanced alerting capability port (`AdvancedAlertingPort` in @alethia/enterprise-api): the
// engine that builds and raises security-event (`authz.*`) alerts.
//
// The alert pipeline itself is core: core stores the rules and channels, matches an event against
// them, throttles, writes the deliveries and dispatches them, for every event. The catalog that
// names and labels events is core too. This module performs the paid part, which is alerting on
// security events: it builds the alert of an authorization decision, and decides, for each
// security alert, whether the organization may have it delivered.
//
// The order of each operation is fixed, and the tests hold it:
//   1. build (or check) the alert;
//   2. ask core whether an enabled rule of the organization would deliver it, and stop with no
//      deliveries when none would. This runs on every authorization decision, so it must not cost
//      an entitlement read for an organization with no rule for the event — the same order core
//      used before this module existed;
//   3. refuse unless the organization holds `advancedAlerting`;
//   4. only then hand the alert to core's pipeline.

import type {
  AdvancedAlertingPort,
  AdvancedAlertingPortContext,
  PortRefusal,
  PortResult,
  SecurityAlert,
  SecurityAlertOutcome,
} from "@alethia/enterprise-api";
import type { Entitlements } from "@/lib/authz/types";

/** The entitlement every operation of the port requires. */
export const ADVANCED_ALERTING_CAPABILITY = "advancedAlerting";

/** The refusal an organization without the entitlement is given. */
export const ADVANCED_ALERTING_NOT_ENTITLED_MESSAGE = "Security alerts require an Enterprise plan.";

/** What the port needs from the enterprise module. */
export interface AdvancedAlertingPortDeps {
  /** The entitlements an organization holds: the instance licence when it grants, else its plan. */
  resolveEntitlements: (orgId: string) => Promise<Entitlements>;
}

/** The refusal for an organization that does not hold the entitlement. */
function notEntitled(): PortRefusal {
  return {
    reason: "not-entitled",
    capability: ADVANCED_ALERTING_CAPABILITY,
    message: ADVANCED_ALERTING_NOT_ENTITLED_MESSAGE,
  };
}

/**
 * The refusal for an alert of organization `orgId`, or null when that organization holds the
 * entitlement. No organization at all is refused.
 */
async function advancedAlertingRefusal(
  deps: AdvancedAlertingPortDeps,
  orgId: string,
): Promise<PortRefusal | null> {
  if (!orgId) return notEntitled();
  return (await deps.resolveEntitlements(orgId)).advancedAlerting === true ? null : notEntitled();
}

/**
 * Raises one built security alert: no deliveries when no rule would deliver it, a refusal when
 * the organization lacks the entitlement, else the deliveries core's pipeline created.
 */
async function raise(
  deps: AdvancedAlertingPortDeps,
  alert: SecurityAlert,
  ctx: AdvancedAlertingPortContext,
): Promise<PortResult<SecurityAlertOutcome>> {
  if (!ctx.catalog.isSecurityKey(alert.eventKey)) {
    throw new Error(`advanced alerting: ${alert.eventKey} is not a security event key`);
  }
  if (!(await ctx.matches(alert))) return { ok: true, value: { deliveries: 0 } };
  const refused = await advancedAlertingRefusal(deps, alert.organizationId);
  if (refused) return { ok: false, refusal: refused };
  return { ok: true, value: { deliveries: await ctx.deliver(alert) } };
}

/**
 * The advanced alerting port. Every operation decides its own entitlement before it delivers
 * anything.
 *
 * @param deps the entitlement resolver of the enterprise module
 */
export function advancedAlertingPort(deps: AdvancedAlertingPortDeps): AdvancedAlertingPort {
  return {
    securityEvent: (input, ctx) => raise(deps, input, ctx),
    decision: (input, ctx) => {
      // The alert of one authorization decision: a denial is a warning, an allow is information.
      const eventKey = ctx.catalog.decisionKey(input.resourceType, input.action, input.allowed);
      const label = ctx.catalog.label(eventKey);
      return raise(
        deps,
        {
          organizationId: input.organizationId,
          eventKey,
          fields: {
            title: input.allowed ? `Allowed: ${label}` : `Denied: ${label}`,
            severity: input.allowed ? "info" : "warning",
            actor_id: input.actorId,
            action: input.action,
            resource_type: input.resourceType,
            resource_id: input.resourceId,
          },
        },
        ctx,
      );
    },
  };
}
