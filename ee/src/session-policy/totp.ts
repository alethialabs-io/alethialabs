// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Time-based one-time passwords (RFC 6238, over the HOTP of RFC 4226) on `node:crypto` alone, with
// the parameters every authenticator app reads from an `otpauth://` URI by default: HMAC-SHA-1,
// six digits, a 30-second step. The seed is 20 random bytes (RFC 4226 §4 recommends 160 bits),
// shown to the person once as base32 and stored only sealed (./store).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Seconds per time step (RFC 6238 X). */
export const TOTP_PERIOD_SECONDS = 30;

/** Digits per code. */
export const TOTP_DIGITS = 6;

/**
 * How many steps either side of now a code is accepted from: one, so a code typed in the last
 * seconds of its step, or on a device whose clock is up to 30 seconds off, still works (RFC 6238
 * §5.2 recommends at most one step of network delay).
 */
export const TOTP_WINDOW_STEPS = 1;

/** Bytes of seed. */
const SEED_BYTES = 20;

/** The RFC 4648 base32 alphabet. */
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Encodes bytes as unpadded RFC 4648 base32, the form an `otpauth://` URI carries. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Decodes base32, ignoring case, spaces and padding. Throws on any other character, because a seed
 * that does not decode is a stored value this module did not write.
 */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("totp: the seed is not base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random seed, as base32. */
export function generateTotpSeed(): string {
  return base32Encode(randomBytes(SEED_BYTES));
}

/** The time step `at` falls in. */
export function totpStep(at: Date): number {
  return Math.floor(at.getTime() / 1000 / TOTP_PERIOD_SECONDS);
}

/** The HOTP value of `seed` (raw bytes) for `counter`, as a zero-padded string (RFC 4226 §5.3). */
export function hotp(seed: Uint8Array, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", seed).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** The code `seed` (base32) shows during `step`. */
export function totpCode(seed: string, step: number): string {
  return hotp(base32Decode(seed), step);
}

/** Whether a string is shaped like a code: exactly {@link TOTP_DIGITS} digits. */
export function isTotpCodeShape(code: string): boolean {
  return new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(code);
}

/** Compares two codes in time that does not depend on where they first differ. */
function sameCode(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The step whose code `code` is, within {@link TOTP_WINDOW_STEPS} of `now`, or null when it is no
 * code of the window. A step at or before `lastUsedStep` never matches: a code is accepted once
 * (RFC 6238 §5.2), and so is any code older than the last one accepted.
 */
export function matchTotp(seed: string, code: string, now: Date, lastUsedStep: number | null): number | null {
  const digits = code.replace(/\s/g, "");
  if (!isTotpCodeShape(digits)) return null;
  const key = base32Decode(seed);
  const current = totpStep(now);
  let matched: number | null = null;
  // Every step of the window is computed, matched or not, so the time taken does not say which.
  for (let step = current - TOTP_WINDOW_STEPS; step <= current + TOTP_WINDOW_STEPS; step += 1) {
    if (sameCode(hotp(key, step), digits) && matched === null) matched = step;
  }
  if (matched === null) return null;
  if (lastUsedStep !== null && matched <= lastUsedStep) return null;
  return matched;
}

/**
 * The `otpauth://` URI an authenticator app scans (the Key Uri Format): the issuer, the account
 * label, and the parameters above stated explicitly.
 */
export function otpauthUri(seed: string, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({
    secret: seed,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
