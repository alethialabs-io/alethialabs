// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `session-policy` registry entry (EDN-E9): built, and what it adds to the instance. Its own file
// so building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.

import { describe, expect, it } from "vitest";
import { ENTERPRISE_FEATURES, register, signInPolicyGate } from "../index";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";
import { feature } from "./index";

describe("the session-policy registry entry", () => {
  it("is this directory's entry, built, mounting passkeys and its plugin, a gate part, a sign-in listener and the policy port", () => {
    const core = stubCore();
    expect(registryEntry("session-policy")).toBe(feature);
    expect(contributionsOf(registryEntry("session-policy"), core, stubFeatureContext(core))).toEqual({
      id: "session-policy",
      built: true,
      authPlugins: ["passkey", "alethia-session-policy"],
      provides: ["onSsoSignIn", "signInPolicy", "signInPolicyWrite"],
    });
  });

  it("composes into a sign-in gate on its own, and its part is a function", () => {
    const ctx = stubFeatureContext(stubCore());
    expect(registryEntry("session-policy").signInPolicy?.(ctx)).toBeTypeOf("function");
    expect(signInPolicyGate([registryEntry("session-policy")], ctx)).toBeTypeOf("function");
  });

  it("is the registry's sign-in policy port provider, and register mounts that port", () => {
    expect(ENTERPRISE_FEATURES.find((entry) => entry.signInPolicyWrite)?.id).toBe("session-policy");
    expect(register(stubCore()).signInPolicy).toBeDefined();
  });
});
