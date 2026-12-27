// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret");
  vi.stubEnv("BETTER_AUTH_URL", "https://app.test");
  vi.stubEnv("ALETHIA_TRUSTED_IP_HEADER", "");
});

describe("trusted IP header configuration", () => {
  it("defaults to the hosted Cloudflare header", async () => {
    const { getAuthConfig } = await import("@/lib/config/auth");
    expect(getAuthConfig().trustedIpHeader).toBe("cf-connecting-ip");
  });

  it("normalizes an operator-selected header", async () => {
    vi.stubEnv("ALETHIA_TRUSTED_IP_HEADER", "X-Real-IP");
    const { getAuthConfig } = await import("@/lib/config/auth");
    expect(getAuthConfig().trustedIpHeader).toBe("x-real-ip");
  });

  it("rejects a list or malformed header name", async () => {
    vi.stubEnv("ALETHIA_TRUSTED_IP_HEADER", "x-real-ip, x-forwarded-for");
    const { getAuthConfig } = await import("@/lib/config/auth");
    expect(() => getAuthConfig()).toThrow("ALETHIA_TRUSTED_IP_HEADER");
  });
});

describe("the auth rate-limit switch in production", () => {
  const hosted = { NODE_ENV: "production", ALETHIA_DEPLOYMENT_MODE: "hosted" };

  it("refuses to boot a hosted production deployment with the limits switched off", async () => {
    const { assertAuthRateLimitSetting, authRateLimitSetting } = await import("@/lib/config/auth");
    const env = { ...hosted, ALETHIA_AUTH_RATE_LIMIT: "0" };
    expect(authRateLimitSetting(env)).toBe("refuse");
    expect(() => assertAuthRateLimitSetting(env)).toThrow(/ALETHIA_AUTH_RATE_LIMIT=0/);
  });

  it("warns, and boots, any other production build with the limits switched off (CI, self-managed)", async () => {
    const { assertAuthRateLimitSetting, authRateLimitSetting } = await import("@/lib/config/auth");
    for (const mode of [undefined, "self-managed"]) {
      const env = { NODE_ENV: "production", ALETHIA_DEPLOYMENT_MODE: mode, ALETHIA_AUTH_RATE_LIMIT: "0" };
      expect(authRateLimitSetting(env)).toBe("warn");
      expect(() => assertAuthRateLimitSetting(env)).not.toThrow();
    }
  });

  it("says nothing when the limits are on, or outside a production build", async () => {
    const { authRateLimitSetting } = await import("@/lib/config/auth");
    expect(authRateLimitSetting({ ...hosted })).toBe("ok");
    expect(authRateLimitSetting({ ...hosted, ALETHIA_AUTH_RATE_LIMIT: "" })).toBe("ok");
    expect(authRateLimitSetting({ NODE_ENV: "development", ALETHIA_DEPLOYMENT_MODE: "hosted", ALETHIA_AUTH_RATE_LIMIT: "0" })).toBe("ok");
  });

  it("keeps the limits on in a hosted production deployment even when the switch is set", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
    vi.stubEnv("ALETHIA_AUTH_RATE_LIMIT", "0");
    const { getAuthRateLimit } = await import("@/lib/config/auth");
    expect(getAuthRateLimit().enabled).toBe(true);
  });

  it("honours the switch outside hosted production (the end-to-end suites)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "");
    vi.stubEnv("ALETHIA_AUTH_RATE_LIMIT", "0");
    const { getAuthRateLimit } = await import("@/lib/config/auth");
    expect(getAuthRateLimit().enabled).toBe(false);
  });
});
