// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// A person's own second factor, against the in-memory store: setting up an authenticator app,
// proving it on a session, recovery codes used once, the lockout, a code accepted once, and the rule
// that only a session that has proved a factor may add another.

import { beforeEach, describe, expect, it } from "vitest";
import type { EncryptedSecret } from "@/types/jsonb.types";
import { memorySessionPolicyStore, memoryTables, type MemoryTables } from "./memory-store";
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } from "./recovery-codes";
import {
  confirmTotpEnrolment,
  type FactorCaller,
  type FactorResult,
  factorStatus,
  regenerateRecoveryCodes,
  removeTotpFactor,
  type SecondFactorDeps,
  startTotpEnrolment,
  verifySecondFactor,
} from "./second-factor";
import { totpCode, totpStep } from "./totp";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";

let tables: MemoryTables;
let clock: Date;
let deps: SecondFactorDeps;

/** A reversible stand-in for the keyring: the fields, as JSON, in `data`. */
function seal(fields: Record<string, string>): EncryptedSecret {
  return { v: 1, kid: "test", iv: "iv", tag: "tag", data: JSON.stringify(fields) };
}

/** Opens what {@link seal} sealed. */
function open(envelope: EncryptedSecret): Record<string, string> {
  const parsed: unknown = JSON.parse(envelope.data);
  if (typeof parsed !== "object" || parsed === null) throw new Error("not sealed here");
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

/** The caller, with this session's proof as the store has it. */
async function caller(): Promise<FactorCaller> {
  return {
    userId: USER,
    email: "ana@example.com",
    sessionId: SESSION,
    sessionProvedFactor: await deps.store.sessionProvedFactor(SESSION),
  };
}

/** The value of a result, failing the test on a refusal. */
function value<T>(result: FactorResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}`);
  return result.value;
}

/** The refusal code of a result, failing the test on a value. */
function refusal<T>(result: FactorResult<T>): string {
  if (result.ok) throw new Error("expected a refusal");
  return result.refusal.code;
}

/** Moves the clock on by `seconds`. */
function advance(seconds: number): void {
  clock = new Date(clock.getTime() + seconds * 1000);
}

/** The code the app shows now. */
function currentCode(secret: string): string {
  return totpCode(secret, totpStep(clock));
}

/** A code that is not the current one. */
function wrongCode(secret: string): string {
  const right = currentCode(secret);
  return right === "000000" ? "111111" : "000000";
}

/** Sets up and confirms an authenticator app; answers its seed and the first recovery codes. */
async function enrolled(): Promise<{ secret: string; recoveryCodes: string[] }> {
  const { secret } = value(await startTotpEnrolment(deps, await caller()));
  const { recoveryCodes } = value(await confirmTotpEnrolment(deps, await caller(), currentCode(secret)));
  advance(30);
  return { secret, recoveryCodes };
}

/** A fresh session that has proved nothing. */
function newSession(): void {
  tables.sessions = [
    {
      id: SESSION,
      userId: USER,
      signInMethod: "email_otp",
      secondFactorVerifiedAt: null,
      secondFactorKind: null,
      lastActiveAt: null,
      idpMfaAsserted: null,
    },
  ];
}

beforeEach(() => {
  tables = memoryTables();
  clock = new Date("2026-12-04T10:00:00Z");
  deps = { store: memorySessionPolicyStore(tables, () => clock), seal, open, now: () => clock };
  newSession();
});

describe("setting up an authenticator app", () => {
  it("hands back the seed once, stores it sealed and unconfirmed, and it counts for nothing yet", async () => {
    const enrolment = value(await startTotpEnrolment(deps, await caller()));
    expect(enrolment.otpauthUri).toContain(`secret=${enrolment.secret}`);
    expect(enrolment.otpauthUri).toContain("issuer=Alethia");
    const [row] = tables.factors;
    expect(row?.sealedSeed.data).toContain(enrolment.secret);
    expect(row?.verifiedAt).toBeNull();
    expect(await deps.store.heldFactors(USER)).toEqual({ totp: false, passkey: false });
    expect(await factorStatus(deps, USER)).toEqual({
      totp: { verified: false, recoveryCodesLeft: 0, locked: false },
      passkey: false,
    });
  });

  it("confirms with a code from the app: ten recovery codes, stored as hashes, and this session proved it", async () => {
    const { secret } = value(await startTotpEnrolment(deps, await caller()));
    const { recoveryCodes } = value(await confirmTotpEnrolment(deps, await caller(), currentCode(secret)));
    expect(recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(recoveryCodes).size).toBe(RECOVERY_CODE_COUNT);
    const [row] = tables.factors;
    expect(row?.verifiedAt).not.toBeNull();
    const hashes = recoveryCodes.map((code) => hashRecoveryCode(normalizeRecoveryCode(code) ?? ""));
    expect(row?.recoveryCodeHashes).toEqual(hashes);
    expect(JSON.stringify(tables)).not.toContain(recoveryCodes[0]);
    expect(tables.sessions[0]).toMatchObject({ secondFactorKind: "totp" });
    expect(tables.sessions[0]?.secondFactorVerifiedAt).not.toBeNull();
  });

  it("refuses a wrong confirmation code, and counts it", async () => {
    const { secret } = value(await startTotpEnrolment(deps, await caller()));
    expect(refusal(await confirmTotpEnrolment(deps, await caller(), wrongCode(secret)))).toBe("INVALID_CODE");
    expect(tables.factors[0]?.failedCount).toBe(1);
    expect(tables.factors[0]?.verifiedAt).toBeNull();
  });

  it("starting again replaces an unconfirmed app", async () => {
    const first = value(await startTotpEnrolment(deps, await caller()));
    const second = value(await startTotpEnrolment(deps, await caller()));
    expect(second.secret).not.toBe(first.secret);
    expect(tables.factors).toHaveLength(1);
    expect(refusal(await confirmTotpEnrolment(deps, await caller(), currentCode(first.secret)))).toBe("INVALID_CODE");
  });

  it("refuses a second app while one is confirmed, and confirming with nothing pending", async () => {
    await enrolled();
    expect(refusal(await startTotpEnrolment(deps, await caller()))).toBe("FACTOR_ALREADY_SET_UP");
    expect(refusal(await confirmTotpEnrolment(deps, await caller(), "123456"))).toBe("NO_PENDING_ENROLMENT");
  });

  it("takes a session that proved a factor when the person already holds one", async () => {
    tables.passkeys.add(USER);
    expect(refusal(await startTotpEnrolment(deps, await caller()))).toBe("SECOND_FACTOR_REQUIRED");
    for (const session of tables.sessions) session.signInMethod = "passkey";
    expect((await startTotpEnrolment(deps, await caller())).ok).toBe(true);
  });
});

describe("proving the factor on a session", () => {
  it("accepts a code from the app and records the proof on this session", async () => {
    const { secret } = await enrolled();
    newSession();
    const proof = value(await verifySecondFactor(deps, await caller(), currentCode(secret)));
    expect(proof).toEqual({ kind: "totp", recoveryCodesLeft: null });
    expect(tables.sessions[0]).toMatchObject({ secondFactorKind: "totp", secondFactorVerifiedAt: clock });
  });

  it("accepts a code once", async () => {
    const { secret } = await enrolled();
    const code = currentCode(secret);
    expect((await verifySecondFactor(deps, await caller(), code)).ok).toBe(true);
    expect(refusal(await verifySecondFactor(deps, await caller(), code))).toBe("INVALID_CODE");
  });

  it("refuses with no confirmed app", async () => {
    expect(refusal(await verifySecondFactor(deps, await caller(), "123456"))).toBe("NO_FACTOR");
    value(await startTotpEnrolment(deps, await caller()));
    expect(refusal(await verifySecondFactor(deps, await caller(), "123456"))).toBe("NO_FACTOR");
  });

  it("uses a recovery code once, recording the proof as a recovery code", async () => {
    const { recoveryCodes } = await enrolled();
    const code = recoveryCodes[3] ?? "";
    newSession();
    const proof = value(await verifySecondFactor(deps, await caller(), code.toUpperCase()));
    expect(proof).toEqual({ kind: "recovery_code", recoveryCodesLeft: RECOVERY_CODE_COUNT - 1 });
    expect(tables.sessions[0]).toMatchObject({ secondFactorKind: "recovery_code" });
    expect(refusal(await verifySecondFactor(deps, await caller(), code))).toBe("INVALID_CODE");
    expect((await factorStatus(deps, USER)).totp?.recoveryCodesLeft).toBe(RECOVERY_CODE_COUNT - 1);
  });

  it("refuses a recovery code of the wrong shape without looking it up", async () => {
    await enrolled();
    expect(refusal(await verifySecondFactor(deps, await caller(), "not-a-code"))).toBe("INVALID_CODE");
  });
});

describe("the lockout", () => {
  it("locks after five wrong codes in a row, and then refuses a right one until it lifts", async () => {
    const { secret, recoveryCodes } = await enrolled();
    for (let i = 0; i < 4; i += 1) {
      expect(refusal(await verifySecondFactor(deps, await caller(), wrongCode(secret)))).toBe("INVALID_CODE");
    }
    expect((await factorStatus(deps, USER)).totp?.locked).toBe(false);
    expect(refusal(await verifySecondFactor(deps, await caller(), "zzzzz-zzzzz"))).toBe("INVALID_CODE");
    expect((await factorStatus(deps, USER)).totp?.locked).toBe(true);

    expect(refusal(await verifySecondFactor(deps, await caller(), currentCode(secret)))).toBe("FACTOR_LOCKED");
    expect(refusal(await verifySecondFactor(deps, await caller(), recoveryCodes[0] ?? ""))).toBe("FACTOR_LOCKED");
    expect(refusal(await regenerateRecoveryCodes(deps, await caller(), currentCode(secret)))).toBe("FACTOR_LOCKED");
    expect(refusal(await removeTotpFactor(deps, await caller(), currentCode(secret)))).toBe("FACTOR_LOCKED");
    expect(tables.factors).toHaveLength(1);

    advance(15 * 60 + 1);
    expect((await verifySecondFactor(deps, await caller(), currentCode(secret))).ok).toBe(true);
  });

  it("a right code resets the count", async () => {
    const { secret } = await enrolled();
    for (let i = 0; i < 4; i += 1) await verifySecondFactor(deps, await caller(), wrongCode(secret));
    expect(tables.factors[0]?.failedCount).toBe(4);
    expect((await verifySecondFactor(deps, await caller(), currentCode(secret))).ok).toBe(true);
    expect(tables.factors[0]?.failedCount).toBe(0);
  });

  it("locks an unconfirmed enrolment too", async () => {
    const { secret } = value(await startTotpEnrolment(deps, await caller()));
    for (let i = 0; i < 5; i += 1) await confirmTotpEnrolment(deps, await caller(), wrongCode(secret));
    expect(refusal(await confirmTotpEnrolment(deps, await caller(), currentCode(secret)))).toBe("FACTOR_LOCKED");
  });
});

describe("recovery codes and removal", () => {
  it("replaces every recovery code, given a current code; the old ones stop working", async () => {
    const { secret, recoveryCodes } = await enrolled();
    const fresh = value(await regenerateRecoveryCodes(deps, await caller(), currentCode(secret)));
    expect(fresh.recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(fresh.recoveryCodes).not.toContain(recoveryCodes[0]);
    expect(refusal(await verifySecondFactor(deps, await caller(), recoveryCodes[0] ?? ""))).toBe("INVALID_CODE");
    expect((await verifySecondFactor(deps, await caller(), fresh.recoveryCodes[0] ?? "")).ok).toBe(true);
  });

  it("refuses a new set without a right code, and with no app", async () => {
    const { secret } = await enrolled();
    expect(refusal(await regenerateRecoveryCodes(deps, await caller(), wrongCode(secret)))).toBe("INVALID_CODE");
    expect(refusal(await regenerateRecoveryCodes(deps, await caller(), generateRecoveryCodes()[0] ?? ""))).toBe(
      "INVALID_CODE",
    );
    await deps.store.removeFactor(USER);
    expect(refusal(await regenerateRecoveryCodes(deps, await caller(), "123456"))).toBe("NO_FACTOR");
  });

  it("removes the app given a code or a recovery code, and refuses a wrong one", async () => {
    const { secret, recoveryCodes } = await enrolled();
    expect(refusal(await removeTotpFactor(deps, await caller(), wrongCode(secret)))).toBe("INVALID_CODE");
    expect(tables.factors).toHaveLength(1);
    value(await removeTotpFactor(deps, await caller(), recoveryCodes[0] ?? ""));
    expect(tables.factors).toHaveLength(0);
    expect(refusal(await removeTotpFactor(deps, await caller(), "123456"))).toBe("NO_FACTOR");
  });

  it("removes an unconfirmed app without a code", async () => {
    value(await startTotpEnrolment(deps, await caller()));
    value(await removeTotpFactor(deps, await caller(), ""));
    expect(tables.factors).toHaveLength(0);
  });
});
