// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// EDN-E11 — the OpenFGA engine's decisions for an ACTIVE member, against a scripted store. The
// #5472 suite (openfga-pdp.test.ts) covers the non-member refusal; this one covers the parity rules
// the engine shares with PostgresRbacPDP: explicit deny wins over any allow, an org-wide allow lists
// every org instance minus the denied ones, an org-wide deny lists nothing, and without an org-wide
// allow the list is exactly what the store's deny-aware `can_<action>` relation names.

import { describe, expect, it, vi } from "vitest";
import { type FgaReader, OpenFgaPdp, type PdpCore } from "./openfga-pdp";

const ORG = "org-1";
const ACTOR = { userId: "user-1", orgId: ORG };
const USER = "user:user-1";

/** What the scripted store holds: the relations that answer allowed, and listObjects per relation. */
interface Store {
  allowed: ReadonlySet<string>;
  objects?: Record<string, string[] | undefined>;
}

/** The key the scripted store answers `check` by. */
function key(relation: string, object: string): string {
  return `${relation}@${object}`;
}

/** An engine for an active member over `store`, with one allow and one deny check per decision. */
function engine(store: Store) {
  const client: FgaReader = {
    check: vi.fn(async ({ relation, object }) => ({ allowed: store.allowed.has(key(relation, object)) })),
    listObjects: vi.fn(async ({ relation }) => ({ objects: store.objects?.[relation] })),
  };
  const enforceDecision = vi.fn();
  const core: PdpCore = {
    lacksActiveMembership: async () => false,
    fga: {
      checksFor: (type, action, opts) => [
        { relation: `${type}_${action}`, object: `org:${opts.orgId}` },
        ...(opts.id ? [{ relation: `can_${action}`, object: `${type}:${opts.id}` }] : []),
      ],
      denyChecksFor: (type, action, opts) => (opts.id ? [{ relation: `deny_${action}`, object: `${type}:${opts.id}` }] : []),
      enforceDecision,
      listOrgResourceIds: async () => ["p-1", "p-2", "p-3"],
    },
  };
  return { pdp: new OpenFgaPdp(core, client), client, enforceDecision };
}

describe("OpenFgaPdp.can — explicit deny wins", () => {
  it("allows through the org-wide capability when nothing denies", async () => {
    const { pdp } = engine({ allowed: new Set([key("project_view", "org:org-1")]) });
    expect(await pdp.can(ACTOR, "view", { type: "project", id: "p-1" })).toEqual({ allowed: true });
  });

  it("a per-instance deny vetoes the org-wide allow", async () => {
    const { pdp } = engine({
      allowed: new Set([key("project_view", "org:org-1"), key("deny_view", "project:p-1")]),
    });
    expect(await pdp.can(ACTOR, "view", { type: "project", id: "p-1" })).toEqual({
      allowed: false,
      reason: "explicit_deny",
    });
  });

  it("answers no_grant when no allow check passes", async () => {
    const { pdp } = engine({ allowed: new Set() });
    expect(await pdp.can(ACTOR, "view", { type: "project", id: "p-1" })).toEqual({ allowed: false, reason: "no_grant" });
  });

  it("asks the store as the actor, for every allow and deny check", async () => {
    const { pdp, client } = engine({ allowed: new Set() });
    await pdp.can(ACTOR, "edit", { type: "project", id: "p-9" });
    expect(client.check).toHaveBeenCalledTimes(3);
    expect(client.check).toHaveBeenCalledWith({ user: USER, relation: "deny_edit", object: "project:p-9" });
  });
});

describe("OpenFgaPdp.enforce and bulkCheck", () => {
  it("enforce hands core the decision it reached, so core decides how to refuse", async () => {
    const { pdp, enforceDecision } = engine({ allowed: new Set() });
    const resource = { type: "project" as const, id: "p-1" };
    await pdp.enforce(ACTOR, "view", resource);
    expect(enforceDecision).toHaveBeenCalledWith(ACTOR, "view", resource, { allowed: false, reason: "no_grant" });
  });

  it("bulkCheck answers each check in order", async () => {
    const { pdp } = engine({
      allowed: new Set([key("can_view", "project:p-1"), key("can_view", "project:p-2"), key("deny_view", "project:p-2")]),
    });
    expect(
      await pdp.bulkCheck(ACTOR, [
        { action: "view", resource: { type: "project", id: "p-1" } },
        { action: "view", resource: { type: "project", id: "p-2" } },
        { action: "view", resource: { type: "project", id: "p-3" } },
      ]),
    ).toEqual([
      { allowed: true },
      { allowed: false, reason: "explicit_deny" },
      { allowed: false, reason: "no_grant" },
    ]);
  });
});

describe("OpenFgaPdp.listAccessible", () => {
  it("with an org-wide allow, lists every org instance minus the denied ones", async () => {
    const { pdp, client } = engine({
      allowed: new Set([key("project_view", "org:org-1")]),
      objects: { deny_view: ["project:p-2", "malformed"] },
    });
    expect(await pdp.listAccessible(ACTOR, "view", "project")).toEqual(["p-1", "p-3"]);
    expect(client.listObjects).toHaveBeenCalledWith({ user: USER, relation: "deny_view", type: "project" });
  });

  it("with an org-wide allow and no denials returned, lists every org instance", async () => {
    const { pdp } = engine({ allowed: new Set([key("project_view", "org:org-1")]) });
    expect(await pdp.listAccessible(ACTOR, "view", "project")).toEqual(["p-1", "p-2", "p-3"]);
  });

  it("an org-wide deny on the permission lists nothing", async () => {
    const { pdp, client } = engine({
      allowed: new Set([key("project_view", "org:org-1"), key("project_deny_view", "org:org-1")]),
    });
    expect(await pdp.listAccessible(ACTOR, "view", "project")).toEqual([]);
    expect(client.listObjects).not.toHaveBeenCalled();
  });

  it("without an org-wide allow, lists what the deny-aware can_<action> relation names", async () => {
    const { pdp, client } = engine({
      allowed: new Set(),
      objects: { can_edit: ["project:p-7", "project:", "project:p-8"] },
    });
    expect(await pdp.listAccessible(ACTOR, "edit", "project")).toEqual(["p-7", "p-8"]);
    expect(client.listObjects).toHaveBeenCalledWith({ user: USER, relation: "can_edit", type: "project" });
  });

  it("without an org-wide allow and an empty answer, lists nothing", async () => {
    const { pdp } = engine({ allowed: new Set() });
    expect(await pdp.listAccessible(ACTOR, "edit", "project")).toEqual([]);
  });
});
