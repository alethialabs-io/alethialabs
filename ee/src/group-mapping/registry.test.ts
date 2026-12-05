// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `group-mapping` registry entry (EDN-E6): built, and what it adds to the instance. Its own file
// so building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.

import { describe, expect, it } from "vitest";
import { ENTERPRISE_FEATURES, register } from "../index";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";
import { feature } from "./index";

describe("the group-mapping registry entry", () => {
  it("is this directory's entry, built, providing the identity group port, a sign-in listener and the sweep", () => {
    const core = stubCore();
    expect(registryEntry("group-mapping")).toBe(feature);
    expect(contributionsOf(registryEntry("group-mapping"), core, stubFeatureContext(core))).toEqual({
      id: "group-mapping",
      built: true,
      authPlugins: [],
      provides: ["identityGroups", "onSsoSignIn", "start"],
    });
  });

  it("is the registry's identity group port provider, and register mounts that port", () => {
    expect(ENTERPRISE_FEATURES.find((entry) => entry.identityGroups)?.id).toBe("group-mapping");
    expect(register(stubCore()).identityGroups).toBeDefined();
  });

  it("starts its sweep, and the sweep's stop resolves", async () => {
    const stop = registryEntry("group-mapping").start?.(stubFeatureContext(stubCore()));
    expect(stop).toBeTypeOf("function");
    await expect(Promise.resolve(stop?.())).resolves.toBeUndefined();
  });
});
