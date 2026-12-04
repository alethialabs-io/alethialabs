// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// An organization's sign-in policy as the gate's evaluators read it (editions identity spec §3.1).
//
// The gate itself is composed in ../index (`signInPolicyGate`): every module's part, asked in
// registry order, the personal organization never gated. `readOrgSignInPolicy` is the one reader
// for those parts (enforced SSO in ../enforced-sso; the second factor and session lifetime in
// ../session-policy), so a missing row means the same defaults to each of them.

import { sql } from "drizzle-orm";
import type { IdpGroupSource } from "@/lib/db/schema";
import type { ScopeQueryRunner } from "../scope";

/** One organization's `org_sign_in_policy` row, as the evaluators read it. */
export interface OrgSignInPolicy {
  /** E5: a session enters only if it signed in through one of the organization's verified providers. */
  ssoEnforced: boolean;
  /** E9: a session enters only once it has proved a second factor. */
  requireSecondFactor: boolean;
  /** E9: only passkeys or security keys count as the second factor. */
  secondFactorPhishingResistantOnly: boolean;
  /** E9: an SSO session counts as a second factor only if the identity provider asserted MFA. */
  requireIdpMfaClaim: boolean;
  /** E9: absolute session lifetime in minutes; null is the instance default. */
  sessionMaxAgeMinutes: number | null;
  /** E9: idle timeout in minutes; null is none. */
  sessionIdleMinutes: number | null;
  /** E7: just-in-time provisioning, honoured only while no SCIM connection is active. */
  jitProvisioning: boolean;
  /** E6: the one group source that authorizes. */
  groupSource: IdpGroupSource;
  /** E6: the claim or attribute read when `groupSource` is `sso_claim`. */
  groupClaim: string;
}

/** The policy of an organization with no row: the column defaults, which ask nothing of a session. */
export const DEFAULT_ORG_SIGN_IN_POLICY: Readonly<OrgSignInPolicy> = Object.freeze({
  ssoEnforced: false,
  requireSecondFactor: false,
  secondFactorPhishingResistantOnly: false,
  requireIdpMfaClaim: false,
  sessionMaxAgeMinutes: null,
  sessionIdleMinutes: null,
  jitProvisioning: true,
  groupSource: "none",
  groupClaim: "groups",
});

/** A boolean column, or a thrown error: a policy read wrongly must not read as "off". */
function booleanColumn(row: object, column: string): boolean {
  const value: unknown = Reflect.get(row, column);
  if (typeof value === "boolean") return value;
  throw new Error(`sign-in-policy: row has no boolean "${column}"`);
}

/** A nullable integer column, or a thrown error. */
function minutesColumn(row: object, column: string): number | null {
  const value: unknown = Reflect.get(row, column);
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new Error(`sign-in-policy: row has no integer "${column}"`);
}

/** A text column, or a thrown error. */
function textColumn(row: object, column: string): string {
  const value: unknown = Reflect.get(row, column);
  if (typeof value === "string") return value;
  throw new Error(`sign-in-policy: row has no text "${column}"`);
}

/** Whether a value is one of the group sources the table's CHECK allows. */
function isGroupSource(value: string): value is IdpGroupSource {
  return value === "none" || value === "scim" || value === "sso_claim";
}

/**
 * Organization `organizationId`'s sign-in policy: its row, or {@link DEFAULT_ORG_SIGN_IN_POLICY}
 * when it has none. A row that cannot be read throws rather than answering the defaults, because
 * the defaults are the most permissive policy there is.
 */
export async function readOrgSignInPolicy(
  db: ScopeQueryRunner,
  organizationId: string,
): Promise<OrgSignInPolicy> {
  const rows = await db.execute(sql`
    select sso_enforced, require_second_factor, second_factor_phishing_resistant_only,
           require_idp_mfa_claim, session_max_age_minutes, session_idle_minutes,
           jit_provisioning, group_source, group_claim
    from org_sign_in_policy
    where org_id = ${organizationId}
    limit 1
  `);
  const row: unknown = rows[0];
  if (row === undefined) return { ...DEFAULT_ORG_SIGN_IN_POLICY };
  if (typeof row !== "object" || row === null) {
    throw new Error("sign-in-policy: the policy row is not a record");
  }
  const groupSource = textColumn(row, "group_source");
  if (!isGroupSource(groupSource)) {
    throw new Error(`sign-in-policy: unknown group source "${groupSource}"`);
  }
  return {
    ssoEnforced: booleanColumn(row, "sso_enforced"),
    requireSecondFactor: booleanColumn(row, "require_second_factor"),
    secondFactorPhishingResistantOnly: booleanColumn(row, "second_factor_phishing_resistant_only"),
    requireIdpMfaClaim: booleanColumn(row, "require_idp_mfa_claim"),
    sessionMaxAgeMinutes: minutesColumn(row, "session_max_age_minutes"),
    sessionIdleMinutes: minutesColumn(row, "session_idle_minutes"),
    jitProvisioning: booleanColumn(row, "jit_provisioning"),
    groupSource,
    groupClaim: textColumn(row, "group_claim"),
  };
}

