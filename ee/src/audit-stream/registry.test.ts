// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `audit-stream` registry entry (EDN-E8): built, and what it adds to the instance. Its own file
// so building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.

import { describe, expect, it, vi } from "vitest";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";
import { feature } from "./index";

describe("the audit-stream registry entry", () => {
  it("is this directory's entry, built, providing its delivery worker and nothing else", () => {
    const core = stubCore();
    expect(registryEntry("audit-stream")).toBe(feature);
    expect(contributionsOf(registryEntry("audit-stream"), core, stubFeatureContext(core))).toEqual({
      id: "audit-stream",
      built: true,
      authPlugins: [],
      provides: ["start"],
    });
  });

  it("registers its supervised loop, and its worker stops cleanly over an empty database", async () => {
    const core = stubCore();
    const stop = registryEntry("audit-stream").start?.(stubFeatureContext(core));
    expect(stop).toBeTypeOf("function");
    await expect(Promise.resolve(stop?.())).resolves.toBeUndefined();
    expect(vi.mocked(core.loops.register)).toHaveBeenCalledWith("audit-stream-delivery", expect.anything());
  });
});
