// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// An owner changing the second-factor and session-lifetime policy (editions identity spec §3.1,
// Q34, Q35), against the in-memory store: who may, the bounds, the Pro-versus-Enterprise split, a
// lapsed plan, and the owner's own factor before a requirement is switched on.

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ORG_SIGN_IN_POLICY, type OrgSignInPolicy } from "../sign-in-policy";
import { memorySessionPolicyStore, memoryTables, type MemoryTables } from "./memory-store";
import {
  type PolicyWriteDeps,
  type PolicyWriteResult,
  type SessionPolicyPatch,
  sessionPolicyPort,
  writeSessionPolicy,
} from "./policy-write";

const OWNER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const ADMIN = "4d2b9e71-8c3f-4a6d-b5e0-1f7a3c9d2e84";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

const COMMUNITY = { requireSecondFactor: false, sessionPolicy: false };
const PRO = { requireSecondFactor: true, sessionPolicy: false };
const ENTERPRISE = { requireSecondFactor: true, sessionPolicy: true };

let tables: MemoryTables;
let stored: OrgSignInPolicy;
let plan: { requireSecondFactor: boolean; sessionPolicy: boolean };
let deps: PolicyWriteDeps;

/** The owner's change to ORG. */
function write(patch: SessionPolicyPatch, userId = OWNER, organizationId = ORG): Promise<PolicyWriteResult> {
  return writeSessionPolicy(deps, { userId, organizationId }, patch);
}

/** The refusal code and capability of a result. */
function refusal(result: PolicyWriteResult): { code: string; capability?: string } {
  if (result.ok) throw new Error("expected a refusal");
  const { code, capability } = result.refusal;
  return capability ? { code, capability } : { code };
}

beforeEach(() => {
  tables = memoryTables();
  tables.owners.add(`${ORG}:${OWNER}`);
  tables.passkeys.add(OWNER);
  stored = { ...DEFAULT_ORG_SIGN_IN_POLICY };
  plan = ENTERPRISE;
  deps = {
    store: memorySessionPolicyStore(tables, () => new Date()),
    readPolicy: async () => stored,
    resolveEntitlements: async () => plan,
  };
});

describe("who may change it", () => {
  it("an active owner, and the change is written with who made it", async () => {
    const result = await write({ requireSecondFactor: true, sessionIdleMinutes: 30 });
    expect(result).toEqual({
      ok: true,
      value: {
        requireSecondFactor: true,
        secondFactorPhishingResistantOnly: false,
        requireIdpMfaClaim: false,
        sessionMaxAgeMinutes: null,
        sessionIdleMinutes: 30,
      },
    });
    expect(tables.policies.get(ORG)).toMatchObject({ requireSecondFactor: true, sessionIdleMinutes: 30, updatedBy: OWNER });
  });

  it("not anyone else, and not for the personal workspace", async () => {
    expect(refusal(await write({ requireSecondFactor: true }, ADMIN))).toEqual({ code: "NOT_AN_OWNER" });
    expect(refusal(await write({ requireSecondFactor: true }, OWNER, OWNER))).toEqual({ code: "PERSONAL_ORGANIZATION" });
    expect(tables.policies.size).toBe(0);
  });
});

describe("the bounds (Q34)", () => {
  it.each([
    [{ sessionMaxAgeMinutes: 59 }],
    [{ sessionMaxAgeMinutes: 43201 }],
    [{ sessionMaxAgeMinutes: 90.5 }],
    [{ sessionIdleMinutes: 14 }],
    [{ sessionIdleMinutes: 10081 }],
  ])("refuses %o", async (patch) => {
    expect(refusal(await write(patch))).toEqual({ code: "OUT_OF_BOUNDS" });
  });

  it("accepts each end, and null as the instance default", async () => {
    expect((await write({ sessionMaxAgeMinutes: 60, sessionIdleMinutes: 15 })).ok).toBe(true);
    expect((await write({ sessionMaxAgeMinutes: 43200, sessionIdleMinutes: 10080 })).ok).toBe(true);
    expect((await write({ sessionMaxAgeMinutes: null, sessionIdleMinutes: null })).ok).toBe(true);
  });
});

describe("the plan split (Q35)", () => {
  it("Pro may require a second factor, and not set a lifetime", async () => {
    plan = PRO;
    expect((await write({ requireSecondFactor: true, requireIdpMfaClaim: true })).ok).toBe(true);
    expect(refusal(await write({ sessionMaxAgeMinutes: 720 }))).toEqual({
      code: "ENTITLEMENT_REQUIRED",
      capability: "sessionPolicy",
    });
    expect(refusal(await write({ sessionIdleMinutes: 30 }))).toEqual({
      code: "ENTITLEMENT_REQUIRED",
      capability: "sessionPolicy",
    });
  });

  it("Enterprise may do both", async () => {
    expect((await write({ requireSecondFactor: true, sessionMaxAgeMinutes: 720, sessionIdleMinutes: 30 })).ok).toBe(true);
  });

  it("without a plan, neither", async () => {
    plan = COMMUNITY;
    expect(refusal(await write({ requireSecondFactor: true }))).toEqual({
      code: "ENTITLEMENT_REQUIRED",
      capability: "requireSecondFactor",
    });
    expect(refusal(await write({ secondFactorPhishingResistantOnly: true }))).toEqual({
      code: "ENTITLEMENT_REQUIRED",
      capability: "requireSecondFactor",
    });
  });

  it("after a lapse, the owner may switch everything off but not tighten it", async () => {
    plan = COMMUNITY;
    stored = { ...stored, requireSecondFactor: true, requireIdpMfaClaim: true, sessionIdleMinutes: 30 };
    expect(refusal(await write({ sessionIdleMinutes: 15 }))).toEqual({
      code: "ENTITLEMENT_REQUIRED",
      capability: "sessionPolicy",
    });
    // Off by one switch while another is still on is still the paid setting.
    expect(refusal(await write({ requireIdpMfaClaim: false }))).toEqual({
      code: "ENTITLEMENT_REQUIRED",
      capability: "requireSecondFactor",
    });
    expect((await write({ sessionIdleMinutes: null })).ok).toBe(true);
    expect((await write({ requireSecondFactor: false, requireIdpMfaClaim: false })).ok).toBe(true);
  });

  it("asks for no entitlement when nothing changes", async () => {
    plan = COMMUNITY;
    stored = { ...stored, requireSecondFactor: true };
    expect(await write({ requireSecondFactor: true })).toMatchObject({ ok: true });
    expect(tables.policies.size).toBe(0);
  });
});

describe("the owner's own factor (§3.1)", () => {
  it("requiring a second factor takes an owner who holds one", async () => {
    tables.passkeys.clear();
    expect(refusal(await write({ requireSecondFactor: true }))).toEqual({ code: "OWNER_NEEDS_SECOND_FACTOR" });
    tables.factors.push({
      id: "f1",
      userId: OWNER,
      sealedSeed: { v: 1, iv: "", tag: "", data: "" },
      recoveryCodeHashes: [],
      verifiedAt: new Date(),
      failedCount: 0,
      lockedUntil: null,
      lastUsedAt: null,
    });
    expect((await write({ requireSecondFactor: true })).ok).toBe(true);
  });

  it("requiring a passkey takes an owner who holds a passkey", async () => {
    tables.passkeys.clear();
    tables.factors.push({
      id: "f1",
      userId: OWNER,
      sealedSeed: { v: 1, iv: "", tag: "", data: "" },
      recoveryCodeHashes: [],
      verifiedAt: new Date(),
      failedCount: 0,
      lockedUntil: null,
      lastUsedAt: null,
    });
    expect(refusal(await write({ requireSecondFactor: true, secondFactorPhishingResistantOnly: true }))).toEqual({
      code: "OWNER_NEEDS_PASSKEY",
    });
    stored = { ...stored, requireSecondFactor: true };
    expect(refusal(await write({ secondFactorPhishingResistantOnly: true }))).toEqual({ code: "OWNER_NEEDS_PASSKEY" });
    tables.passkeys.add(OWNER);
    expect((await write({ secondFactorPhishingResistantOnly: true })).ok).toBe(true);
  });

  it("does not ask when the requirement was already on", async () => {
    tables.passkeys.clear();
    stored = { ...stored, requireSecondFactor: true };
    expect((await write({ requireIdpMfaClaim: true })).ok).toBe(true);
  });
});

describe("the sign-in policy port (#8661)", () => {
  /** The port over deps whose read sees what the store wrote. */
  function port() {
    return sessionPolicyPort({
      ...deps,
      readPolicy: async (organizationId) => ({ ...stored, ...(tables.policies.get(organizationId) ?? {}) }),
    });
  }

  it("applies the same rules as the endpoint for a caller by any credential, and says whether it changed", async () => {
    const first = await port().update({ organizationId: ORG, userId: OWNER, patch: { requireSecondFactor: true } });
    expect(first).toEqual({ ok: true, value: { policy: expect.objectContaining({ requireSecondFactor: true }), changed: true } });
    const again = await port().update({ organizationId: ORG, userId: OWNER, patch: { requireSecondFactor: true } });
    expect(again).toEqual({ ok: true, value: { policy: expect.objectContaining({ requireSecondFactor: true }), changed: false } });
  });

  it("answers the module's refusals unchanged", async () => {
    expect(await port().update({ organizationId: ORG, userId: ADMIN, patch: { requireSecondFactor: true } })).toMatchObject({
      ok: false,
      refusal: { code: "NOT_AN_OWNER" },
    });
    expect(await port().update({ organizationId: OWNER, userId: OWNER, patch: { requireSecondFactor: true } })).toMatchObject({
      ok: false,
      refusal: { code: "PERSONAL_ORGANIZATION" },
    });
    plan = PRO;
    expect(await port().update({ organizationId: ORG, userId: OWNER, patch: { sessionIdleMinutes: 30 } })).toMatchObject({
      ok: false,
      refusal: { code: "ENTITLEMENT_REQUIRED", capability: "sessionPolicy" },
    });
  });
});
