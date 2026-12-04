// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Recovery codes (editions identity spec §3.3, §6.2): ten single-use codes, shown to the person
// once when their authenticator app is confirmed (or when they ask for a new set) and stored only
// as SHA-256 hashes in `user_second_factor.recovery_code_hashes`. Using one removes its hash
// (./store `consumeRecoveryCode`), in the same statement that checks it is there, so a code works
// once however many requests carry it at the same time.
//
// A code is 10 characters from a 31-character alphabet (about 49 bits), shown as two groups of
// five. Its hash is unsalted SHA-256 of the normalized code: the bits come from the CSPRNG, so there
// is no low-entropy secret a salt would protect.

import { createHash, randomInt } from "node:crypto";

/** How many codes a set holds. */
export const RECOVERY_CODE_COUNT = 10;

/** Lower-case letters and digits without the ones read as each other (0/o, 1/l/i). */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** Characters per code, before the separator. */
const CODE_LENGTH = 10;

/** One new code, `xxxxx-xxxxx`. */
function generateRecoveryCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** A new set of {@link RECOVERY_CODE_COUNT} distinct codes. */
export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(generateRecoveryCode());
  return [...codes];
}

/**
 * A code as typed, reduced to the characters that carry it: lower case, without spaces or the
 * separator. Null when what is left is not a code's shape, so it is never hashed or looked up.
 */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input.toLowerCase().replace(/[\s-]/g, "");
  if (clean.length !== CODE_LENGTH) return null;
  for (const char of clean) if (!ALPHABET.includes(char)) return null;
  return clean;
}

/** The stored hash of a normalized code: SHA-256, as lower-case hex. */
export function hashRecoveryCode(normalized: string): string {
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** The stored hashes of a set of codes as they were shown. */
export function hashRecoveryCodes(codes: readonly string[]): string[] {
  return codes.map((code) => {
    const normalized = normalizeRecoveryCode(code);
    if (normalized === null) throw new Error("recovery-codes: a generated code is not a code");
    return hashRecoveryCode(normalized);
  });
}
