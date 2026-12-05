// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// TOTP on node:crypto, against the published test vectors: RFC 4226 Appendix D (HOTP) and RFC 6238
// Appendix B (TOTP, SHA-1, shown here as the six digits an authenticator app displays), plus the
// window, the single use of a code and the URI an app scans.

import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateTotpSeed,
  hotp,
  matchTotp,
  otpauthUri,
  totpCode,
  totpStep,
} from "./totp";

/** The RFC test secret, ASCII "12345678901234567890". */
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");
const RFC_SEED = base32Encode(RFC_SECRET);

describe("base32", () => {
  it("encodes the RFC secret as RFC 4648 base32 and decodes it back", () => {
    expect(RFC_SEED).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode(RFC_SEED).equals(RFC_SECRET)).toBe(true);
  });

  it("decodes regardless of case, spaces and padding", () => {
    expect(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq==").equals(RFC_SECRET)).toBe(true);
  });

  it("encodes a length that is not a multiple of five bytes", () => {
    expect(base32Encode(Buffer.from("f"))).toBe("MY");
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });

  it("refuses a character outside the alphabet", () => {
    expect(() => base32Decode("GEZ1")).toThrow(/not base32/);
  });

  it("makes a new 160-bit seed each time", () => {
    const a = generateTotpSeed();
    const b = generateTotpSeed();
    expect(base32Decode(a)).toHaveLength(20);
    expect(a).not.toBe(b);
  });
});

describe("HOTP (RFC 4226 Appendix D)", () => {
  it("matches every published value for counters 0 to 9", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expect(expected.map((_, counter) => hotp(RFC_SECRET, counter))).toEqual(expected);
  });
});

describe("TOTP (RFC 6238 Appendix B, SHA-1)", () => {
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ])("at %i seconds shows %s", (seconds, code) => {
    expect(totpCode(RFC_SEED, totpStep(new Date(seconds * 1000)))).toBe(code);
  });
});

describe("matchTotp", () => {
  const now = new Date(1111111111 * 1000);
  const step = totpStep(now);

  it("accepts the current code and answers its step", () => {
    expect(matchTotp(RFC_SEED, totpCode(RFC_SEED, step), now, null)).toBe(step);
  });

  it("accepts the code of the step before and after, and nothing further", () => {
    expect(matchTotp(RFC_SEED, totpCode(RFC_SEED, step - 1), now, null)).toBe(step - 1);
    expect(matchTotp(RFC_SEED, totpCode(RFC_SEED, step + 1), now, null)).toBe(step + 1);
    expect(matchTotp(RFC_SEED, totpCode(RFC_SEED, step - 2), now, null)).toBeNull();
    expect(matchTotp(RFC_SEED, totpCode(RFC_SEED, step + 2), now, null)).toBeNull();
  });

  it("accepts a code once: never the last accepted step, nor one before it", () => {
    const code = totpCode(RFC_SEED, step);
    expect(matchTotp(RFC_SEED, code, now, step)).toBeNull();
    expect(matchTotp(RFC_SEED, totpCode(RFC_SEED, step - 1), now, step - 1)).toBeNull();
    expect(matchTotp(RFC_SEED, code, now, step - 1)).toBe(step);
  });

  it("ignores spaces inside a code and refuses anything not six digits", () => {
    const code = totpCode(RFC_SEED, step);
    expect(matchTotp(RFC_SEED, `${code.slice(0, 3)} ${code.slice(3)}`, now, null)).toBe(step);
    expect(matchTotp(RFC_SEED, "12345", now, null)).toBeNull();
    expect(matchTotp(RFC_SEED, "abcdef", now, null)).toBeNull();
    expect(matchTotp(RFC_SEED, `${code}0`, now, null)).toBeNull();
  });

  it("refuses a wrong code of the right shape", () => {
    const wrong = totpCode(RFC_SEED, step) === "000000" ? "111111" : "000000";
    expect(matchTotp(RFC_SEED, wrong, now, null)).toBeNull();
  });
});

describe("otpauthUri", () => {
  it("names the issuer and the account, and states the parameters", () => {
    const uri = new URL(otpauthUri(RFC_SEED, "ana@example.com", "Alethia"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/Alethia:ana@example.com");
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: RFC_SEED,
      issuer: "Alethia",
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
  });
});
