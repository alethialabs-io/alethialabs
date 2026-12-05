// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// An owner changing their organization's second-factor and session-lifetime policy (editions
// identity spec §3.1, §9.2 Q34, §9.3 Q35). The other columns of `org_sign_in_policy` (enforced SSO,
// provisioning, group source) belong to other modules and are never written here.
//
// The rules, in the order they are checked:
//
// 1. Only an active owner of a real organization; the personal organization has no policy.
// 2. The lifetimes are whole minutes within the bounds the table's CHECK holds: absolute 60 to
//    43200 (an hour to 30 days), idle 15 to 10080 (a quarter hour to 7 days); null is the instance
//    default.
// 3. Entitlements (Q35), decided on the result, not the request: the second-factor columns need
//    `requireSecondFactor` (Pro and up) and the lifetime columns need `sessionPolicy` (Enterprise),
//    unless the result leaves that group at its defaults. So an organization whose plan lapsed keeps
//    what it set, enforced, and its owner can still switch it off; it cannot tighten it.
// 4. Requiring a second factor takes an owner who holds one (§3.1), and requiring a passkey or
//    security key takes an owner who holds one of those, so an owner never locks themselves out by
//    switching a requirement on.

import type { IdentityCapability, SignInPolicyPort } from "@alethia/enterprise-api";
import type { Entitlements } from "@/lib/authz/types";
import type { OrgSignInPolicy } from "../sign-in-policy";
import type { SessionPolicyColumns } from "./evaluate";
import type { SessionPolicyStore } from "./store";

/** The absolute lifetime's bounds, in minutes (Q34). */
export const SESSION_MAX_AGE_BOUNDS = { min: 60, max: 43200 } as const;

/** The idle timeout's bounds, in minutes (Q34). */
export const SESSION_IDLE_BOUNDS = { min: 15, max: 10080 } as const;

/** The change an owner asks for: only the columns named change. */
export type SessionPolicyPatch = Partial<SessionPolicyColumns>;

/** Why a policy change was refused. Each code is also the endpoint's error code. */
export type PolicyRefusalCode =
  | "PERSONAL_ORGANIZATION"
  | "NOT_AN_OWNER"
  | "OUT_OF_BOUNDS"
  | "ENTITLEMENT_REQUIRED"
  | "OWNER_NEEDS_SECOND_FACTOR"
  | "OWNER_NEEDS_PASSKEY";

/** A refusal: its code, a sentence safe to show, and the capability an entitlement refusal names. */
export interface PolicyRefusal {
  code: PolicyRefusalCode;
  message: string;
  capability?: IdentityCapability;
}

/** A change's answer: the policy now in force, or why it was refused. */
export type PolicyWriteResult = { ok: true; value: SessionPolicyColumns } | { ok: false; refusal: PolicyRefusal };

/** The refusal sentences. */
export const POLICY_REFUSALS: Record<PolicyRefusalCode, string> = {
  PERSONAL_ORGANIZATION: "Your personal workspace has no sign-in policy.",
  NOT_AN_OWNER: "Only an owner of this organization can change its sign-in policy.",
  OUT_OF_BOUNDS:
    "Set the session lifetime between 1 hour and 30 days, and the idle timeout between 15 minutes and 7 days.",
  ENTITLEMENT_REQUIRED: "Your plan does not include this setting.",
  OWNER_NEEDS_SECOND_FACTOR: "Set up a second factor for your own account before you require one.",
  OWNER_NEEDS_PASSKEY: "Add a passkey or security key to your own account before you require one.",
};

/** A refusal result. */
function refuse(code: PolicyRefusalCode, capability?: IdentityCapability): PolicyWriteResult {
  return { ok: false, refusal: { code, message: POLICY_REFUSALS[code], capability } };
}

/** Who asks for the change, for which organization. */
export interface PolicyWriter {
  userId: string;
  organizationId: string;
}

/** What a change needs. */
export interface PolicyWriteDeps {
  store: SessionPolicyStore;
  readPolicy: (organizationId: string) => Promise<OrgSignInPolicy>;
  resolveEntitlements: (organizationId: string) => Promise<Pick<Entitlements, "requireSecondFactor" | "sessionPolicy">>;
}

/** Whether `value` is null or a whole number of minutes within `bounds`. */
function withinBounds(value: number | null, bounds: { min: number; max: number }): boolean {
  return value === null || (Number.isInteger(value) && value >= bounds.min && value <= bounds.max);
}

/** The policy columns of a stored policy. */
function columnsOf(policy: OrgSignInPolicy): SessionPolicyColumns {
  return {
    requireSecondFactor: policy.requireSecondFactor,
    secondFactorPhishingResistantOnly: policy.secondFactorPhishingResistantOnly,
    requireIdpMfaClaim: policy.requireIdpMfaClaim,
    sessionMaxAgeMinutes: policy.sessionMaxAgeMinutes,
    sessionIdleMinutes: policy.sessionIdleMinutes,
  };
}

/** Whether the second-factor group is at its defaults (every switch off). */
function secondFactorAtDefaults(columns: SessionPolicyColumns): boolean {
  return !columns.requireSecondFactor && !columns.secondFactorPhishingResistantOnly && !columns.requireIdpMfaClaim;
}

/** Whether the lifetime group is at its defaults (both limits the instance's). */
function lifetimeAtDefaults(columns: SessionPolicyColumns): boolean {
  return columns.sessionMaxAgeMinutes === null && columns.sessionIdleMinutes === null;
}

/** Whether a group of columns changed. */
function changed(
  before: SessionPolicyColumns,
  after: SessionPolicyColumns,
  keys: readonly (keyof SessionPolicyColumns)[],
): boolean {
  return keys.some((key) => before[key] !== after[key]);
}

const SECOND_FACTOR_KEYS = ["requireSecondFactor", "secondFactorPhishingResistantOnly", "requireIdpMfaClaim"] as const;
const LIFETIME_KEYS = ["sessionMaxAgeMinutes", "sessionIdleMinutes"] as const;

/** Applies an owner's change to the organization's policy, under the rules above. */
export async function writeSessionPolicy(
  deps: PolicyWriteDeps,
  writer: PolicyWriter,
  patch: SessionPolicyPatch,
): Promise<PolicyWriteResult> {
  const { userId, organizationId } = writer;
  if (organizationId === userId) return refuse("PERSONAL_ORGANIZATION");
  if (!(await deps.store.isActiveOwner(organizationId, userId))) return refuse("NOT_AN_OWNER");

  const before = columnsOf(await deps.readPolicy(organizationId));
  const after: SessionPolicyColumns = { ...before, ...patch };
  if (!withinBounds(after.sessionMaxAgeMinutes, SESSION_MAX_AGE_BOUNDS)) return refuse("OUT_OF_BOUNDS");
  if (!withinBounds(after.sessionIdleMinutes, SESSION_IDLE_BOUNDS)) return refuse("OUT_OF_BOUNDS");

  const secondFactorChanged = changed(before, after, SECOND_FACTOR_KEYS);
  const lifetimeChanged = changed(before, after, LIFETIME_KEYS);
  if (!secondFactorChanged && !lifetimeChanged) return { ok: true, value: after };

  const entitlements = await deps.resolveEntitlements(organizationId);
  if (secondFactorChanged && !secondFactorAtDefaults(after) && !entitlements.requireSecondFactor) {
    return refuse("ENTITLEMENT_REQUIRED", "requireSecondFactor");
  }
  if (lifetimeChanged && !lifetimeAtDefaults(after) && !entitlements.sessionPolicy) {
    return refuse("ENTITLEMENT_REQUIRED", "sessionPolicy");
  }

  const requiringNow = after.requireSecondFactor && !before.requireSecondFactor;
  const passkeyOnlyNow =
    after.requireSecondFactor &&
    after.secondFactorPhishingResistantOnly &&
    (requiringNow || !before.secondFactorPhishingResistantOnly);
  if (requiringNow || passkeyOnlyNow) {
    const held = await deps.store.heldFactors(userId);
    if (requiringNow && !held.totp && !held.passkey) return refuse("OWNER_NEEDS_SECOND_FACTOR");
    if (passkeyOnlyNow && !held.passkey) return refuse("OWNER_NEEDS_PASSKEY");
  }

  await deps.store.writePolicy(organizationId, after, userId);
  return { ok: true, value: after };
}

/**
 * The sign-in policy port over {@link writeSessionPolicy}: the same rules for a caller core has
 * authenticated by any credential (a browser session, a CLI token, an approver), where the plugin's
 * endpoint can only take the caller from a session cookie. Also answers whether the call changed
 * anything, read against the policy as it stood before.
 */
export function sessionPolicyPort(deps: PolicyWriteDeps): SignInPolicyPort {
  return {
    update: async ({ organizationId, userId, patch }) => {
      const before = organizationId === userId ? null : columnsOf(await deps.readPolicy(organizationId));
      const result = await writeSessionPolicy(deps, { userId, organizationId }, patch);
      if (!result.ok) return result;
      const changedAny = before === null || changed(before, result.value, [...SECOND_FACTOR_KEYS, ...LIFETIME_KEYS]);
      return { ok: true, value: { policy: result.value, changed: changedAny } };
    },
  };
}
