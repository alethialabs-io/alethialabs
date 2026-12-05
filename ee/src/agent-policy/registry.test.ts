// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The `agent-policy` registry entry (AGT-L14): built, and what it adds to the instance. Its own file
// so building or changing it never edits the shared registry test (#8859); `instance-edition.test.ts`
// fails when a built module has no file like this one. Expected values are written out by hand.
//
// Its entry is written inline in ../index.ts, over this directory's `agentPolicy`. What the policy
// ANSWERS under each licence is `instance-edition.test.ts`'s ("the agent policy follows the licence").

import { describe, expect, it } from "vitest";
import { ENTERPRISE_FEATURES, register } from "../index";
import { contributionsOf, registryEntry, stubCore, stubFeatureContext } from "../registry-test-context";
import { agentPolicy } from "./index";

describe("the agent-policy registry entry", () => {
  it("is built, and provides this directory's agent policy and nothing else", () => {
    const core = stubCore();
    expect(registryEntry("agent-policy").agentPolicy).toBe(agentPolicy);
    expect(contributionsOf(registryEntry("agent-policy"), core, stubFeatureContext(core))).toEqual({
      id: "agent-policy",
      built: true,
      authPlugins: [],
      provides: ["agentPolicy"],
    });
  });

  it("is the registry's agent policy provider, and register mounts that policy", () => {
    expect(ENTERPRISE_FEATURES.find((entry) => entry.agentPolicy)?.id).toBe("agent-policy");
    expect(register(stubCore()).agentPolicy).toBeDefined();
  });
});
