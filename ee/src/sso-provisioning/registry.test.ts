// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `sso-provisioning` registry entry (#6892): built, and what it adds to the instance. Its own file
// so building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.
//
// The module's code is ../sso-provisioning.ts; its entry is written inline in ../index.ts.

import { describe, expect, it } from "vitest";
import { register } from "../index";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";

describe("the sso-provisioning registry entry", () => {
  it("is built, and mounts its one plugin and nothing else", () => {
    const core = stubCore();
    expect(contributionsOf(registryEntry("sso-provisioning"), core, stubFeatureContext(core))).toEqual({
      id: "sso-provisioning",
      built: true,
      authPlugins: ["alethia-sso-provisioning"],
      provides: [],
    });
  });

  it("is mounted after sso(), so its after-hook sees the member the SSO plugin wrote", () => {
    const ids = (register(stubCore()).authPlugins ?? []).map((plugin) => plugin.id);
    expect(ids.indexOf("sso")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("alethia-sso-provisioning")).toBeGreaterThan(ids.indexOf("sso"));
  });
});
