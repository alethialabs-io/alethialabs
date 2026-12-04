// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Identity-provider group mapping (EDN-E6): IdP groups decide linked-team membership and the member
// role (editions identity spec §3.5, §5, Q9-Q13). This entry is the module's place in ../index's
// registry; it provides
//
//   identityGroups  the port core consults: `reconcileGroups` (./reconcile) and `isTeamManaged`,
//                   which core's team roster asks before a person's hand edit (S4's refusal);
//   onSsoSignIn     the claim capture at each SSO sign-in (./claims), then the reconcile;
//   start           the daily sweep (./sweep).
//
// The administration — claim groups, mappings, the group source and claim, the link-team preview —
// is core's server actions and reads (apps/console/app/server/actions/sso-group-mapping.ts,
// lib/rpc/procedures/sso-group-mapping.ts), which reconcile through this module's port.

import type { IdentityGroupsPort } from "@alethia/enterprise-api";
import type { EnterpriseFeature, EnterpriseFeatureContext } from "../feature";
import { claimCaptureListener } from "./claims";
import { isTeamLinked, reconcileMember } from "./reconcile";
import type { GroupMappingDeps } from "./store";
import { startSweep, sweepGroupMappings } from "./sweep";

/** What the module's members are built from, out of the registry's context. */
export function groupMappingDeps(ctx: EnterpriseFeatureContext): GroupMappingDeps {
  return {
    db: ctx.core.db,
    members: ctx.core.members,
    resolveEntitlements: ctx.resolveEntitlements,
    recordActivity: (actor, action, resource, opts) => ctx.core.recordActivity(actor, action, resource, opts),
  };
}

/** The identity group port over `deps`. */
export function groupMappingPort(deps: GroupMappingDeps): IdentityGroupsPort {
  return {
    reconcileGroups: (input) => reconcileMember(deps, input),
    isTeamManaged: (input) => isTeamLinked(deps.db, input),
  };
}

/** This module's registry entry. */
export const feature: EnterpriseFeature = {
  id: "group-mapping",
  built: true,
  authPlugins: () => [],
  identityGroups: (ctx) => groupMappingPort(groupMappingDeps(ctx)),
  onSsoSignIn: (ctx) => {
    const deps = groupMappingDeps(ctx);
    return claimCaptureListener(deps, (ref) => reconcileMember(deps, ref));
  },
  start: (ctx) => {
    const deps = groupMappingDeps(ctx);
    return startSweep(() => sweepGroupMappings(deps, (ref) => reconcileMember(deps, ref)));
  },
};
