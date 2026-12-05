// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `scim` registry entry (EDN-E7): built, and what it adds to the instance. Its own file so
// building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.

import { afterEach, describe, expect, it, vi } from "vitest";
import { jitPredicate } from "../index";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";
import { feature } from "./index";

/** A credential hash secret long enough for the module to switch SCIM on. */
const SECRET = "it-8859-scim-credential-hash-secret-0123456789";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the scim registry entry", () => {
  it("is this directory's entry, built, providing the just-in-time predicate and the expiry worker; no plugin while SCIM is off", () => {
    vi.stubEnv("SCIM_CREDENTIAL_HASH_SECRET", "");
    const core = stubCore();
    expect(registryEntry("scim")).toBe(feature);
    expect(contributionsOf(registryEntry("scim"), core, stubFeatureContext(core))).toEqual({
      id: "scim",
      built: true,
      authPlugins: [],
      provides: ["jitAllowed", "start"],
    });
  });

  it("mounts the SCIM plugin and its companion, in that order, once a credential secret is set", () => {
    vi.stubEnv("SCIM_CREDENTIAL_HASH_SECRET", SECRET);
    const core = stubCore();
    expect(contributionsOf(registryEntry("scim"), core, stubFeatureContext(core)).authPlugins).toEqual([
      "scim",
      "alethia-scim",
    ]);
  });

  it("allows just-in-time provisioning while SCIM is off", async () => {
    vi.stubEnv("SCIM_CREDENTIAL_HASH_SECRET", "");
    const ctx = stubFeatureContext(stubCore());
    await expect(jitPredicate([registryEntry("scim")], ctx)?.("org-1")).resolves.toBe(true);
  });

  it("starts no expiry worker while SCIM is off: its stop is a no-op", async () => {
    vi.stubEnv("SCIM_CREDENTIAL_HASH_SECRET", "");
    const stop = registryEntry("scim").start?.(stubFeatureContext(stubCore()));
    expect(stop).toBeTypeOf("function");
    await expect(Promise.resolve(stop?.())).resolves.toBeUndefined();
  });
});
