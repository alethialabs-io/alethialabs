// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `enforced-sso` registry entry (EDN-E5): built, and what it adds to the instance. Its own file
// so building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.

import { describe, expect, it } from "vitest";
import { ENTERPRISE_FEATURES, register, signInPolicyGate } from "../index";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";
import { feature } from "./index";

describe("the enforced-sso registry entry", () => {
  it("is this directory's entry, built, mounting the invitations plugin and a part of the sign-in gate", () => {
    const core = stubCore();
    expect(registryEntry("enforced-sso")).toBe(feature);
    expect(contributionsOf(registryEntry("enforced-sso"), core, stubFeatureContext(core))).toEqual({
      id: "enforced-sso",
      built: true,
      authPlugins: ["alethia-enforced-sso-invitations"],
      provides: ["signInPolicy"],
    });
  });

  it("composes into a sign-in gate on its own, and its part is a function", () => {
    const ctx = stubFeatureContext(stubCore());
    expect(registryEntry("enforced-sso").signInPolicy?.(ctx)).toBeTypeOf("function");
    expect(signInPolicyGate([registryEntry("enforced-sso")], ctx)).toBeTypeOf("function");
  });

  it("comes before session-policy in the registry, so the gate asks for single sign-on before a second factor", () => {
    const at = (id: string) => ENTERPRISE_FEATURES.findIndex((entry) => entry.id === id);
    expect(at("enforced-sso")).toBeGreaterThanOrEqual(0);
    expect(at("enforced-sso")).toBeLessThan(at("session-policy"));
  });

  it("mounts its invitations plugin after sso()", () => {
    const ids = (register(stubCore()).authPlugins ?? []).map((plugin) => plugin.id);
    expect(ids.indexOf("alethia-enforced-sso-invitations")).toBeGreaterThan(ids.indexOf("sso"));
  });
});
