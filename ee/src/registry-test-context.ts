// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The stand-ins the registry's tests share (#8859): `instance-edition.test.ts`, which holds the
// registry-wide invariants, and each module's own `<module>/registry.test.ts`, which asserts that
// module's entry. Test support only — nothing in ./index imports it, so it never reaches the build.
//
// `stubCore` is the CoreContext `register` receives: core's real slug rules and org roles, and every
// other runtime-bound member stubbed. OpenFGA is reported off, so `register` builds no FGA client
// and never touches `db` beyond the empty answers below.

import { vi } from "vitest";
import { orgAc, orgRoles } from "@/lib/authz/org-access-control";
import { COMMUNITY_ENTITLEMENTS, type OrgPlanStanding, planQuotas } from "@/lib/billing/plan";
import type { CoreContext } from "@/lib/enterprise";
import type { LedgerGrant } from "@/lib/entitlements/ledger";
import { reservedOrgSlugRefusal } from "@/lib/routing";
import { orgSlugShapeRefusal } from "@repo/org-slug";
import type { EnterpriseFeature, EnterpriseFeatureContext } from "./feature";
import { ENTERPRISE_FEATURES } from "./index";

/** What a test may put in place of the stub's defaults. */
export interface StubCoreOptions {
  /** The org access control and roles better-auth's organization plugin is built with. */
  orgAc?: unknown;
  orgRoles?: unknown;
  /** Core's team gate; by default it refuses. */
  canOrgCreateTeams?: CoreContext["canOrgCreateTeams"];
  /** The billing read the plan ladder asks; by default no organization has a billing record. */
  standing?: (orgId: string) => Promise<OrgPlanStanding>;
  /** The ledger read the resolver composes from; by default no organization holds a grant. */
  grants?: (orgId: string) => Promise<readonly LedgerGrant[]>;
}

/** The CoreContext `register` receives, with every runtime-bound member stubbed. */
export function stubCore(options: StubCoreOptions = {}): CoreContext {
  const stub = {
    db: { execute: async () => [] },
    orgAc: options.orgAc ?? orgAc,
    orgRoles: options.orgRoles ?? orgRoles,
    reservedOrgSlugRefusal,
    orgSlugShapeRefusal,
    ensureMemberGrant: vi.fn(async () => undefined),
    revokeMemberGrant: vi.fn(async () => undefined),
    sendInviteEmail: vi.fn(async () => undefined),
    canOrgInvite: vi.fn(async () => true),
    canOrgCreateTeams: options.canOrgCreateTeams ?? vi.fn(async () => false),
    syncOrgSeats: vi.fn(async () => undefined),
    emitAlertEvent: vi.fn(),
    recordActivity: vi.fn(),
    plans: {
      community: COMMUNITY_ENTITLEMENTS,
      quotas: planQuotas,
      standing: options.standing ?? (async (): Promise<OrgPlanStanding> => ({ plan: "community", inForce: false })),
      grants: options.grants ?? (async (): Promise<readonly LedgerGrant[]> => []),
    },
    newOrgSetup: {
      stampMetadata: vi.fn(async () => null),
      recordCreated: vi.fn(async () => undefined),
      keepStoredMarker: vi.fn(async () => null),
    },
    isOrgMember: vi.fn(async () => false),
    roleChangeOwnerRefusal: vi.fn(async () => null),
    removalOwnerRefusal: vi.fn(async () => null),
    isNonActiveMember: vi.fn(async () => false),
    inviterRefusal: vi.fn(async () => null),
    fga: { isEnabled: () => false },
    // The audit-stream worker's host (EDN-E8): a loop registry that runs the pass, a database with
    // no destinations, and an activity subscription that never fires.
    loops: { register: vi.fn(async () => undefined), supervise: async (_id: string, fn: () => Promise<unknown>) => fn() },
    onActivityAppended: () => () => {},
  };
  // A test-only stub: `db` and most of `fga` are never reached with OpenFGA off (see above).
  return stub as unknown as CoreContext;
}

/** A feature context over `core` whose identity group port answers as no module provides one. */
export function stubFeatureContext(core: CoreContext): EnterpriseFeatureContext {
  return {
    core,
    resolveEntitlements: async () => COMMUNITY_ENTITLEMENTS,
    identityGroups: {
      reconcileGroups: async () => ({ ok: true, value: { teamsAdded: [], teamsRemoved: [], roleSet: null } }),
      isTeamManaged: async () => false,
    },
  };
}

/**
 * The registry's entry for module `id`. Throws when the registry has none, so a module's own test
 * fails by name when its entry is dropped from ./index.
 */
export function registryEntry(id: string): EnterpriseFeature {
  const entry = ENTERPRISE_FEATURES.find((feature) => feature.id === id);
  if (!entry) throw new Error(`ENTERPRISE_FEATURES has no entry "${id}"`);
  return entry;
}

/** What one registry entry adds to the instance, as its own test writes it out by hand. */
export interface Contributions {
  id: string;
  built: boolean;
  /** The ids of the Better Auth plugins it mounts, in order. */
  authPlugins: string[];
  /** The optional members it provides (`EnterpriseFeature`), sorted. */
  provides: string[];
}

/** Reads what `feature` contributes, under `core` and `ctx`. */
export function contributionsOf(
  feature: EnterpriseFeature,
  core: CoreContext,
  ctx: EnterpriseFeatureContext,
): Contributions {
  // Every member the entry carries beyond the three each entry has — read off the object, not from
  // a list here, so a member `EnterpriseFeature` gains later is reported without editing this file.
  const always = new Set(["id", "built", "authPlugins"]);
  return {
    id: feature.id,
    built: feature.built,
    authPlugins: feature.authPlugins(core, ctx).map((plugin) => plugin.id),
    provides: Object.keys(feature)
      .filter((name) => !always.has(name) && Reflect.get(feature, name) !== undefined)
      .sort(),
  };
}
