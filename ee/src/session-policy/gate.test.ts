// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The session policy's part of the sign-in gate (editions identity spec §6.2, §6.3), against the
// in-memory store: each way a session satisfies the second-factor requirement, each step-up it
// answers otherwise, the absolute and idle limits, the idle clock it keeps, and the record of an
// identity provider's MFA assertion.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInPolicySession } from "@/lib/enterprise";
import { DEFAULT_ORG_SIGN_IN_POLICY, type OrgSignInPolicy } from "../sign-in-policy";
import { SESSION_POLICY_MESSAGES } from "./evaluate";
import { sessionPolicyPart } from "./gate";
import { assertsMfa, idpMfaListener } from "./idp-mfa";
import { memorySessionPolicyStore, memoryTables, type MemoryTables } from "./memory-store";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const OTHER_ORG = "b2f6d8e0-3c5a-4f7b-9d1e-4a6c8e0f2b3d";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const ORG_IDP = "6f1c3a52-6a51-4a8e-9d55-3c0f8e1b2a77";
const OTHER_IDP = "7a2d4b63-7b62-4b9f-ae66-4d1f9f2c3b88";
const NIL = "00000000-0000-0000-0000-000000000000";

let tables: MemoryTables;
let clock: Date;
let policy: OrgSignInPolicy;

/** The part under test, reading {@link policy}. */
function part() {
  return sessionPolicyPart({
    store: memorySessionPolicyStore(tables, () => clock),
    readPolicy: async () => policy,
    now: () => clock,
  });
}

/** A session of USER created `ageMinutes` ago, with `facts` on top. */
function session(facts: Partial<SignInPolicySession> = {}, ageMinutes = 5): SignInPolicySession {
  return {
    id: SESSION,
    userId: USER,
    createdAt: new Date(clock.getTime() - ageMinutes * 60_000),
    signInMethod: "email_otp",
    signInProvider: null,
    ssoProviderId: null,
    idpMfaAsserted: null,
    secondFactorVerifiedAt: null,
    secondFactorKind: null,
    lastActiveAt: null,
    ...facts,
  };
}

/** The gate's answer for `s` entering ORG. */
async function decide(s: SignInPolicySession, org = ORG): Promise<SignInPolicyDecision> {
  return part()(s, org);
}

beforeEach(() => {
  tables = memoryTables();
  clock = new Date("2026-12-04T10:00:00Z");
  policy = { ...DEFAULT_ORG_SIGN_IN_POLICY };
  tables.ssoProviders.add(`${ORG_IDP}:${ORG}`);
  tables.ssoProviders.add(`${OTHER_IDP}:${OTHER_ORG}`);
  tables.sessions.push({
    id: SESSION,
    userId: USER,
    signInMethod: "email_otp",
    secondFactorVerifiedAt: null,
    secondFactorKind: null,
    lastActiveAt: null,
    idpMfaAsserted: null,
  });
});

describe("a policy that asks nothing", () => {
  it("answers ok for any session, the absent one included", async () => {
    expect(await decide(session())).toEqual({ kind: "ok" });
    expect(await decide(session({ id: NIL, signInMethod: null, createdAt: new Date(0) }))).toEqual({ kind: "ok" });
  });
});

describe("the second-factor requirement (§6.2)", () => {
  beforeEach(() => {
    policy = { ...policy, requireSecondFactor: true };
  });

  it("is satisfied by a session that proved a factor of any kind", async () => {
    for (const kind of ["totp", "recovery_code", "passkey"] as const) {
      expect(await decide(session({ secondFactorVerifiedAt: clock, secondFactorKind: kind }))).toEqual({ kind: "ok" });
    }
  });

  it("is satisfied by a passkey sign-in, which is both factors", async () => {
    expect(await decide(session({ signInMethod: "passkey" }))).toEqual({ kind: "ok" });
  });

  it("is satisfied by a sign-in through the organization's own identity provider", async () => {
    expect(await decide(session({ signInMethod: "sso", ssoProviderId: ORG_IDP }))).toEqual({ kind: "ok" });
  });

  it("is not satisfied by a sign-in through another organization's provider, or a provider that is gone", async () => {
    expect((await decide(session({ signInMethod: "sso", ssoProviderId: OTHER_IDP }))).kind).toBe("enrol_second_factor");
    expect((await decide(session({ signInMethod: "sso", ssoProviderId: null }))).kind).toBe("enrol_second_factor");
  });

  it("asks a person holding a factor to prove it, and one holding none to set one up", async () => {
    expect(await decide(session())).toEqual({
      kind: "enrol_second_factor",
      capability: "requireSecondFactor",
      message: SESSION_POLICY_MESSAGES.enrolSecondFactor,
    });
    tables.factors.push({
      id: "f1",
      userId: USER,
      sealedSeed: { v: 1, iv: "", tag: "", data: "" },
      recoveryCodeHashes: [],
      verifiedAt: clock,
      failedCount: 0,
      lockedUntil: null,
      lastUsedAt: null,
    });
    expect(await decide(session())).toEqual({
      kind: "second_factor",
      capability: "requireSecondFactor",
      message: SESSION_POLICY_MESSAGES.secondFactor,
    });
  });

  it("counts a passkey as a factor held", async () => {
    tables.passkeys.add(USER);
    expect((await decide(session())).kind).toBe("second_factor");
  });

  it("refuses a session with no record of how it signed in", async () => {
    expect((await decide(session({ signInMethod: null }))).kind).toBe("enrol_second_factor");
    expect((await decide(session({ id: NIL, signInMethod: null }))).kind).toBe("enrol_second_factor");
  });

  describe("with only phishing-resistant factors", () => {
    beforeEach(() => {
      policy = { ...policy, secondFactorPhishingResistantOnly: true };
    });

    it("accepts a passkey proof or a passkey sign-in, and not a code", async () => {
      expect(await decide(session({ secondFactorVerifiedAt: clock, secondFactorKind: "passkey" }))).toEqual({ kind: "ok" });
      expect(await decide(session({ signInMethod: "passkey" }))).toEqual({ kind: "ok" });
      expect((await decide(session({ secondFactorVerifiedAt: clock, secondFactorKind: "totp" }))).kind).toBe(
        "enrol_second_factor",
      );
      expect((await decide(session({ secondFactorVerifiedAt: clock, secondFactorKind: "recovery_code" }))).kind).toBe(
        "enrol_second_factor",
      );
    });

    it("asks someone with an app but no passkey to add one, and someone with a passkey to use it", async () => {
      expect(await decide(session())).toEqual({
        kind: "enrol_second_factor",
        capability: "requireSecondFactor",
        message: SESSION_POLICY_MESSAGES.enrolPasskey,
      });
      tables.passkeys.add(USER);
      expect(await decide(session())).toEqual({
        kind: "second_factor",
        capability: "requireSecondFactor",
        message: SESSION_POLICY_MESSAGES.passkey,
      });
    });

    it("still counts the organization's own SSO session", async () => {
      expect(await decide(session({ signInMethod: "sso", ssoProviderId: ORG_IDP }))).toEqual({ kind: "ok" });
    });
  });

  describe("requiring the identity provider to assert MFA (Q33)", () => {
    beforeEach(() => {
      policy = { ...policy, requireIdpMfaClaim: true };
    });

    it("counts an SSO session only when the provider asserted MFA", async () => {
      const sso = { signInMethod: "sso" as const, ssoProviderId: ORG_IDP };
      expect(await decide(session({ ...sso, idpMfaAsserted: true }))).toEqual({ kind: "ok" });
      expect((await decide(session({ ...sso, idpMfaAsserted: false }))).kind).toBe("enrol_second_factor");
      expect((await decide(session({ ...sso, idpMfaAsserted: null }))).kind).toBe("enrol_second_factor");
    });

    it("lets an SSO session without the assertion prove Alethia's own factor instead", async () => {
      const proved = { secondFactorVerifiedAt: clock, secondFactorKind: "totp" as const };
      expect(
        await decide(session({ signInMethod: "sso", ssoProviderId: ORG_IDP, idpMfaAsserted: false, ...proved })),
      ).toEqual({ kind: "ok" });
    });
  });
});

describe("the lifetime limits (§6.3)", () => {
  it("sends a session older than the absolute lifetime to sign in again", async () => {
    policy = { ...policy, sessionMaxAgeMinutes: 60 };
    expect(await decide(session({}, 59))).toEqual({ kind: "ok" });
    expect(await decide(session({}, 61))).toEqual({
      kind: "reauthenticate",
      capability: "sessionPolicy",
      message: SESSION_POLICY_MESSAGES.absolute,
    });
  });

  it("sends a session idle longer than the timeout to sign in again, counting from its last activity", async () => {
    policy = { ...policy, sessionIdleMinutes: 15 };
    const idle = { kind: "reauthenticate", capability: "sessionPolicy", message: SESSION_POLICY_MESSAGES.idle };
    expect(await decide(session({ lastActiveAt: new Date(clock.getTime() - 14 * 60_000) }, 600))).toEqual({ kind: "ok" });
    expect(await decide(session({ lastActiveAt: new Date(clock.getTime() - 16 * 60_000) }, 600))).toEqual(idle);
    // Never marked active: idle since it was created.
    expect(await decide(session({}, 16))).toEqual(idle);
    expect(await decide(session({}, 14))).toEqual({ kind: "ok" });
  });

  it("checks the lifetime before the second factor, and holds the absent session to both", async () => {
    policy = { ...policy, sessionMaxAgeMinutes: 60, requireSecondFactor: true };
    expect((await decide(session({}, 120))).kind).toBe("reauthenticate");
    expect((await decide(session({ id: NIL, signInMethod: null, createdAt: new Date(0) }))).kind).toBe("reauthenticate");
  });

  it("does not let a passkey or a proved factor outlive the limit", async () => {
    policy = { ...policy, sessionMaxAgeMinutes: 60, requireSecondFactor: true };
    expect((await decide(session({ signInMethod: "passkey" }, 61))).kind).toBe("reauthenticate");
  });
});

describe("the idle clock", () => {
  it("marks a session active when it is let in, at most once a minute", async () => {
    const row = () => tables.sessions[0];
    await decide(session());
    expect(row()?.lastActiveAt).toEqual(clock);
    const first = clock;
    clock = new Date(clock.getTime() + 30_000);
    await decide(session());
    expect(row()?.lastActiveAt).toEqual(first);
    clock = new Date(clock.getTime() + 31_000);
    await decide(session());
    expect(row()?.lastActiveAt).toEqual(clock);
  });

  it("never marks a session that was sent to sign in again or to prove a factor", async () => {
    policy = { ...policy, sessionMaxAgeMinutes: 60 };
    await decide(session({}, 61));
    expect(tables.sessions[0]?.lastActiveAt).toBeNull();
    policy = { ...DEFAULT_ORG_SIGN_IN_POLICY, requireSecondFactor: true };
    await decide(session());
    expect(tables.sessions[0]?.lastActiveAt).toBeNull();
  });

  it("lets a session in when the clock cannot be moved", async () => {
    const store = memorySessionPolicyStore(tables, () => clock);
    const failing = sessionPolicyPart({
      store: { ...store, touchSession: async () => Promise.reject(new Error("db down")) },
      readPolicy: async () => policy,
      now: () => clock,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await failing(session(), ORG)).toEqual({ kind: "ok" });
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("the identity provider's MFA assertion (Q33)", () => {
  it("reads OIDC amr: mfa or hwk assert it; anything else, or none, does not", () => {
    const oidc = { protocol: "oidc" as const, authnContextClassRef: null };
    expect(assertsMfa({ ...oidc, amr: ["pwd", "mfa"] })).toBe(true);
    expect(assertsMfa({ ...oidc, amr: ["hwk"] })).toBe(true);
    expect(assertsMfa({ ...oidc, amr: ["pwd", "otp"] })).toBe(false);
    expect(assertsMfa({ ...oidc, amr: null })).toBe(false);
  });

  it("records SAML as not asserting it while the plugin hands no AuthnContext", () => {
    expect(assertsMfa({ protocol: "saml", amr: null, authnContextClassRef: null })).toBe(false);
    expect(assertsMfa({ protocol: "saml", amr: null, authnContextClassRef: "https://refeds.org/profile/mfa" })).toBe(true);
    expect(
      assertsMfa({
        protocol: "saml",
        amr: null,
        authnContextClassRef: "urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport",
      }),
    ).toBe(false);
  });

  it("writes the answer on the session the sign-in created", async () => {
    const listener = idpMfaListener(memorySessionPolicyStore(tables, () => clock));
    const signIn = {
      userId: USER,
      sessionId: SESSION,
      organizationId: ORG,
      providerId: "acme",
      ssoProviderRowId: ORG_IDP,
      protocol: "oidc" as const,
      groupClaim: "groups",
      groups: null,
      amr: ["mfa"],
      authnContextClassRef: null,
    };
    await listener(signIn);
    expect(tables.sessions[0]?.idpMfaAsserted).toBe(true);
    await listener({ ...signIn, amr: ["pwd"] });
    expect(tables.sessions[0]?.idpMfaAsserted).toBe(false);
  });
});
