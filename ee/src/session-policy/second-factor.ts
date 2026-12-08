// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// A person's own second factor (editions identity spec §3.3, §6.2): setting up an authenticator
// app, proving it (or a recovery code) on the current session, replacing the recovery codes and
// removing the app. Passkeys are the `@better-auth/passkey` plugin's (./index); this module only
// counts them.
//
// Each operation is the person's, on their own session, and answers a {@link FactorResult}: a value,
// or a refusal ./plugin turns into the endpoint's error. The rules:
//
// - A new authenticator app may be set up only while the person has none confirmed. To replace one
//   they remove it first, which takes a current code or a recovery code.
// - Adding a factor of any kind while the person already holds one takes a session that has proved
//   a factor (./plugin applies the same rule to registering a passkey), so a second factor is only
//   ever added by someone who can already prove one.
// - Five wrong codes in a row (./store MAX_FAILED_ATTEMPTS), of either kind, lock the factor for
//   fifteen minutes (LOCKOUT_MINUTES); a locked factor accepts nothing, a right code included.
// - A TOTP code is accepted once; a recovery code is removed when it is used.
// - Registering a passkey counts as proving a factor on the registering session (./plugin's
//   after-hook), as confirming an authenticator app does (`confirmTotpEnrolment`).

import type { SessionSecondFactorKind } from "@/lib/db/schema";
import type { EncryptedSecret } from "@/types/jsonb.types";
import { generateRecoveryCodes, hashRecoveryCode, hashRecoveryCodes, normalizeRecoveryCode } from "./recovery-codes";
import { LOCKOUT_MINUTES, type SessionPolicyStore, type StoredFactor } from "./store";
import { generateTotpSeed, isTotpCodeShape, matchTotp, otpauthUri } from "./totp";

/** The issuer an authenticator app lists the account under. */
export const TOTP_ISSUER = "Alethia";

/** Why an operation on a person's factor was refused. Each code is also the endpoint's error code. */
export type FactorRefusalCode =
  | "FACTOR_ALREADY_SET_UP"
  | "NO_FACTOR"
  | "NO_PENDING_ENROLMENT"
  | "INVALID_CODE"
  | "FACTOR_LOCKED"
  | "SECOND_FACTOR_REQUIRED";

/** A refusal: its code and a sentence safe to show the person. */
export interface FactorRefusal {
  code: FactorRefusalCode;
  message: string;
}

/** An operation's answer: its value, or why it was refused. */
export type FactorResult<T> = { ok: true; value: T } | { ok: false; refusal: FactorRefusal };

/** The refusal sentences. */
export const FACTOR_REFUSALS: Record<FactorRefusalCode, string> = {
  FACTOR_ALREADY_SET_UP: "You already have an authenticator app set up. Remove it before you set up another.",
  NO_FACTOR: "You have no authenticator app set up.",
  NO_PENDING_ENROLMENT: "Start setting up your authenticator app again.",
  INVALID_CODE: "That code is not valid.",
  FACTOR_LOCKED: `Too many wrong codes. Try again in ${LOCKOUT_MINUTES} minutes.`,
  SECOND_FACTOR_REQUIRED: "Confirm a second factor you already have before you change your factors.",
};

/** A refusal result. */
function refuse<T>(code: FactorRefusalCode): FactorResult<T> {
  return { ok: false, refusal: { code, message: FACTOR_REFUSALS[code] } };
}

/** The signed-in person and the session the request carries, as the endpoint resolved them. */
export interface FactorCaller {
  userId: string;
  email: string;
  sessionId: string;
  /** Whether this session has proved a factor: a recorded proof, or a passkey sign-in. */
  sessionProvedFactor: boolean;
}

/** What setting up an authenticator app answers: the seed, once, in both forms an app accepts. */
export interface TotpEnrolment {
  /** The seed as base32, for typing in by hand. */
  secret: string;
  /** The `otpauth://` URI, for a QR code. */
  otpauthUri: string;
}

/** What the person's factors look like, without any secret. */
export interface FactorStatus {
  totp: { verified: boolean; recoveryCodesLeft: number; locked: boolean } | null;
  passkey: boolean;
}

/** What the operations need: the statements, and the keyring through core. */
export interface SecondFactorDeps {
  store: SessionPolicyStore;
  seal: (fields: Record<string, string>) => EncryptedSecret;
  open: (envelope: EncryptedSecret) => Record<string, string>;
  now: () => Date;
}

/** The seed inside a sealed envelope. */
function seedOf(deps: SecondFactorDeps, factor: StoredFactor): string {
  const seed = deps.open(factor.sealedSeed).seed;
  if (typeof seed !== "string" || seed.length === 0) throw new Error("session-policy: the sealed seed has no seed");
  return seed;
}

/** Whether a caller may add a factor: they hold none yet, or this session has proved one. */
export async function mayAddFactor(store: SessionPolicyStore, caller: FactorCaller): Promise<boolean> {
  if (caller.sessionProvedFactor) return true;
  const held = await store.heldFactors(caller.userId);
  return !held.totp && !held.passkey;
}

/** A proof checked against a confirmed factor: which kind it was, or a refusal. */
type ProofResult = FactorResult<{ kind: SessionSecondFactorKind; recoveryCodesLeft: number | null }>;

/**
 * Checks `code` against a confirmed factor: a six-digit code as TOTP, anything else as a recovery
 * code. A wrong code counts towards the lockout; a locked factor refuses before looking.
 */
async function checkProof(deps: SecondFactorDeps, factor: StoredFactor, code: string): Promise<ProofResult> {
  if (factor.locked) return refuse("FACTOR_LOCKED");
  const digits = code.replace(/\s/g, "");
  if (isTotpCodeShape(digits)) {
    const step = matchTotp(seedOf(deps, factor), digits, deps.now(), factor.lastUsedStep);
    if (step !== null && (await deps.store.acceptCode(factor.id, step))) {
      return { ok: true, value: { kind: "totp", recoveryCodesLeft: null } };
    }
  } else {
    const normalized = normalizeRecoveryCode(code);
    if (normalized !== null) {
      const left = await deps.store.consumeRecoveryCode(factor.id, hashRecoveryCode(normalized));
      if (left !== null) return { ok: true, value: { kind: "recovery_code", recoveryCodesLeft: left } };
    }
  }
  await deps.store.recordFailure(factor.id);
  return refuse("INVALID_CODE");
}

/** The person's factors, as the console shows them. */
export async function factorStatus(deps: SecondFactorDeps, userId: string): Promise<FactorStatus> {
  const [factor, held] = await Promise.all([deps.store.readFactor(userId), deps.store.heldFactors(userId)]);
  return {
    totp: factor
      ? { verified: factor.verified, recoveryCodesLeft: factor.recoveryCodesLeft, locked: factor.locked }
      : null,
    passkey: held.passkey,
  };
}

/**
 * Starts setting up an authenticator app: a new seed, stored sealed and unconfirmed (replacing an
 * unconfirmed one), and handed back once so the person can add it to their app.
 */
export async function startTotpEnrolment(
  deps: SecondFactorDeps,
  caller: FactorCaller,
): Promise<FactorResult<TotpEnrolment>> {
  if (!(await mayAddFactor(deps.store, caller))) return refuse("SECOND_FACTOR_REQUIRED");
  const seed = generateTotpSeed();
  if (!(await deps.store.startEnrolment(caller.userId, deps.seal({ seed })))) return refuse("FACTOR_ALREADY_SET_UP");
  return { ok: true, value: { secret: seed, otpauthUri: otpauthUri(seed, caller.email, TOTP_ISSUER) } };
}

/**
 * Confirms the authenticator app with a code from it: the factor counts from now, this session is
 * recorded as having proved it, and the first ten recovery codes are handed back, once.
 */
export async function confirmTotpEnrolment(
  deps: SecondFactorDeps,
  caller: FactorCaller,
  code: string,
): Promise<FactorResult<{ recoveryCodes: string[] }>> {
  const factor = await deps.store.readFactor(caller.userId);
  if (!factor || factor.verified) return refuse("NO_PENDING_ENROLMENT");
  if (factor.locked) return refuse("FACTOR_LOCKED");
  const step = matchTotp(seedOf(deps, factor), code, deps.now(), factor.lastUsedStep);
  if (step === null) {
    await deps.store.recordFailure(factor.id);
    return refuse("INVALID_CODE");
  }
  const recoveryCodes = generateRecoveryCodes();
  if (!(await deps.store.confirmEnrolment(factor.id, step, hashRecoveryCodes(recoveryCodes)))) {
    return refuse("NO_PENDING_ENROLMENT");
  }
  await deps.store.markSessionVerified(caller.sessionId, caller.userId, "totp");
  return { ok: true, value: { recoveryCodes } };
}

/**
 * Proves the person's second factor on the current session with a code from their app or a
 * recovery code: the step-up the sign-in policy gate asks for.
 */
export async function verifySecondFactor(
  deps: SecondFactorDeps,
  caller: FactorCaller,
  code: string,
): Promise<FactorResult<{ kind: SessionSecondFactorKind; recoveryCodesLeft: number | null }>> {
  const factor = await deps.store.readFactor(caller.userId);
  if (!factor || !factor.verified) return refuse("NO_FACTOR");
  const proof = await checkProof(deps, factor, code);
  if (!proof.ok) return proof;
  await deps.store.markSessionVerified(caller.sessionId, caller.userId, proof.value.kind);
  return proof;
}

/** Replaces every recovery code, given a current code from the app; the new set is handed back once. */
export async function regenerateRecoveryCodes(
  deps: SecondFactorDeps,
  caller: FactorCaller,
  code: string,
): Promise<FactorResult<{ recoveryCodes: string[] }>> {
  const factor = await deps.store.readFactor(caller.userId);
  if (!factor || !factor.verified) return refuse("NO_FACTOR");
  if (factor.locked) return refuse("FACTOR_LOCKED");
  const step = matchTotp(seedOf(deps, factor), code, deps.now(), factor.lastUsedStep);
  if (step === null || !(await deps.store.acceptCode(factor.id, step))) {
    await deps.store.recordFailure(factor.id);
    return refuse("INVALID_CODE");
  }
  const recoveryCodes = generateRecoveryCodes();
  await deps.store.replaceRecoveryCodes(factor.id, hashRecoveryCodes(recoveryCodes));
  return { ok: true, value: { recoveryCodes } };
}

/**
 * Removes the authenticator app and its recovery codes, given a current code or a recovery code.
 * An unconfirmed app is removed without one. Removing it can leave the person with no factor; an
 * organization that requires one then asks them to set one up at their next request.
 */
export async function removeTotpFactor(
  deps: SecondFactorDeps,
  caller: FactorCaller,
  code: string,
): Promise<FactorResult<{ removed: true }>> {
  const factor = await deps.store.readFactor(caller.userId);
  if (!factor) return refuse("NO_FACTOR");
  if (factor.verified) {
    const proof = await checkProof(deps, factor, code);
    if (!proof.ok) return proof;
  }
  await deps.store.removeFactor(caller.userId);
  return { ok: true, value: { removed: true } };
}
