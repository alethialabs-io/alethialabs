// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Enforced single sign-on's part of the sign-in policy gate (editions identity spec §6.1).
//
// A session complies when it signed in through single sign-on (`sign_in_method = 'sso'`) and the
// provider it signed in through (`sso_provider_id`) is one of the organization's providers whose
// domain is verified. Nothing else complies, with one exception (Q5/Q6): an active OWNER may enter by
// email code. Each such entry is written to the activity log and alerted, once per session and
// organization (./owner-bypass.ts). There are no member exemptions.
//
// WHAT THIS PART IS ASKED ABOUT. ../index's gate asks it for a console request (the request's own
// session) and for every use of a CLI credential (the web session that approved the device login,
// lib/auth/step-up.ts). So the same rule holds both: a member's CLI credential approved by a session
// that does not comply is refused on its next use once enforcement is on, and every use after that
// (F1). A session that is gone, or was never recorded, reaches this part as a record with every
// column NULL and complies with nothing.
//
// WHAT IT DOES NOT ASK. The organization's entitlement. When the licence or plan lapses, enforcement
// keeps enforcing (Q20/Q36); only the settings become read-only (the console's
// app/server/actions/sso-enforcement.ts refuses writes without the `enforcedSso` entitlement). And a
// missing policy row, or one with enforcement off, answers `ok` here and reads nothing more: nothing
// upstream skips an organization without a row.

import { SIGN_IN_POLICY_OK, type SignInPolicyDecision } from "@alethia/enterprise-api";
import { sql } from "drizzle-orm";
import type { SignInPolicySession } from "@/lib/enterprise";
import type { ScopeQueryRunner } from "../scope";
import type { SignInPolicyPart } from "../feature";
import { readOrgSignInPolicy } from "../sign-in-policy";
import { type OwnerBypassDeps, ownerBypassRecorder } from "./owner-bypass";

/** The capability every step-up this part asks for names. */
export const ENFORCED_SSO_CAPABILITY = "enforcedSso";

/** The sentence a session that must sign in through the identity provider is shown. */
export const SSO_REQUIRED_MESSAGE =
  "This organization requires single sign-on. Sign in through its identity provider to continue.";

/** The step-up this part answers for a session that does not comply. */
export const SSO_STEP_UP: SignInPolicyDecision = Object.freeze({
  kind: "sso",
  capability: ENFORCED_SSO_CAPABILITY,
  message: SSO_REQUIRED_MESSAGE,
});

/** The member role that may enter by email code while enforcement is on. */
const OWNER_ROLE = "owner";

/** What this part reads from and reports through. */
export interface EnforcedSsoDeps extends OwnerBypassDeps {
  db: ScopeQueryRunner;
}

/**
 * Whether `providerRowId` is one of organization `organizationId`'s providers with a verified
 * domain. A provider since removed, un-verified, or owned by another organization is not.
 */
export async function isVerifiedOrgProvider(
  db: ScopeQueryRunner,
  organizationId: string,
  providerRowId: string,
): Promise<boolean> {
  const rows = await db.execute(sql`
    select 1 as verified from sso_provider
    where id = ${providerRowId}::uuid and organization_id = ${organizationId}::uuid and domain_verified
    limit 1
  `);
  return rows.length > 0;
}

/** Whether a stored member role (comma-separated, as better-auth writes it) includes `owner`. */
export function roleIncludesOwner(role: string): boolean {
  return role.split(",").some((part) => part.trim() === OWNER_ROLE);
}

/** Whether `userId` is an ACTIVE owner of organization `organizationId`. */
export async function isActiveOwner(db: ScopeQueryRunner, userId: string, organizationId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    select role from member
    where user_id = ${userId}::uuid and organization_id = ${organizationId}::uuid and status = 'active'
    limit 1
  `);
  const row: unknown = rows[0];
  if (typeof row !== "object" || row === null) return false;
  const role: unknown = Reflect.get(row, "role");
  return typeof role === "string" && roleIncludesOwner(role);
}

/** Whether `session` signed in through one of organization `organizationId`'s verified providers. */
export async function isCompliantSsoSession(
  db: ScopeQueryRunner,
  session: SignInPolicySession,
  organizationId: string,
): Promise<boolean> {
  if (session.signInMethod !== "sso" || !session.ssoProviderId) return false;
  return isVerifiedOrgProvider(db, organizationId, session.ssoProviderId);
}

/**
 * This module's part of the gate: `ok` while the organization does not enforce single sign-on, for
 * a compliant session, and for an active owner's email-code session (recorded and alerted); the
 * `sso` step-up for every other session.
 */
export function enforcedSsoPart(deps: EnforcedSsoDeps): SignInPolicyPart {
  const recordBypass = ownerBypassRecorder(deps);
  return async (session, organizationId) => {
    const policy = await readOrgSignInPolicy(deps.db, organizationId);
    if (!policy.ssoEnforced) return SIGN_IN_POLICY_OK;
    if (await isCompliantSsoSession(deps.db, session, organizationId)) return SIGN_IN_POLICY_OK;
    if (session.signInMethod === "email_otp" && (await isActiveOwner(deps.db, session.userId, organizationId))) {
      await recordBypass(session, organizationId);
      return SIGN_IN_POLICY_OK;
    }
    return SSO_STEP_UP;
  };
}
