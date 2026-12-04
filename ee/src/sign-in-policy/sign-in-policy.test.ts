// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// An organization's sign-in policy as the gate's evaluators read it: a missing row is every
// default (nothing asked of a session), and a row that cannot be read throws rather than reading
// as the defaults, which are the most permissive policy there is.

import { describe, expect, it } from "vitest";
import { DEFAULT_ORG_SIGN_IN_POLICY, readOrgSignInPolicy } from "./index";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

/** A query runner that answers every query with `rows`. */
function answering(rows: unknown[]) {
  return { execute: async () => rows };
}

/** A complete row, as postgres-js returns it. */
const ROW = {
  sso_enforced: true,
  require_second_factor: true,
  second_factor_phishing_resistant_only: false,
  require_idp_mfa_claim: true,
  session_max_age_minutes: 720,
  session_idle_minutes: null,
  jit_provisioning: false,
  group_source: "sso_claim",
  group_claim: "roles",
};

describe("readOrgSignInPolicy", () => {
  it("answers the defaults, which ask nothing of a session, for an org with no row", async () => {
    const policy = await readOrgSignInPolicy(answering([]), ORG);
    expect(policy).toEqual(DEFAULT_ORG_SIGN_IN_POLICY);
    expect(policy).toMatchObject({
      ssoEnforced: false,
      requireSecondFactor: false,
      sessionMaxAgeMinutes: null,
      sessionIdleMinutes: null,
    });
  });

  it("hands back a copy, so a caller cannot change the defaults", async () => {
    const policy = await readOrgSignInPolicy(answering([]), ORG);
    policy.ssoEnforced = true;
    expect(DEFAULT_ORG_SIGN_IN_POLICY.ssoEnforced).toBe(false);
  });

  it("reads every column of a row", async () => {
    expect(await readOrgSignInPolicy(answering([ROW]), ORG)).toEqual({
      ssoEnforced: true,
      requireSecondFactor: true,
      secondFactorPhishingResistantOnly: false,
      requireIdpMfaClaim: true,
      sessionMaxAgeMinutes: 720,
      sessionIdleMinutes: null,
      jitProvisioning: false,
      groupSource: "sso_claim",
      groupClaim: "roles",
    });
  });

  it("throws on a row it cannot read rather than answering the defaults", async () => {
    await expect(readOrgSignInPolicy(answering([{ ...ROW, sso_enforced: "yes" }]), ORG)).rejects.toThrow(
      'no boolean "sso_enforced"',
    );
    await expect(readOrgSignInPolicy(answering([{ ...ROW, session_idle_minutes: 1.5 }]), ORG)).rejects.toThrow(
      'no integer "session_idle_minutes"',
    );
    await expect(readOrgSignInPolicy(answering([{ ...ROW, group_source: "ldap" }]), ORG)).rejects.toThrow(
      'unknown group source "ldap"',
    );
    await expect(readOrgSignInPolicy(answering([{ ...ROW, group_claim: null }]), ORG)).rejects.toThrow(
      'no text "group_claim"',
    );
    await expect(readOrgSignInPolicy(answering(["not a row"]), ORG)).rejects.toThrow("not a record");
  });
});
