// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// EDN-E6 — the group-mapping module's decisions, against a scripted database: what the reconcile
// asks the member lifecycle to do for each shape of membership and mapping, what the claim capture
// records, and what the sweep visits. The SQL itself runs against Postgres in the console's
// integration suite (apps/console/tests/integration/group-mapping-reconcile.test.ts).

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import type { MemberLifecycleOutcome } from "@/lib/authz/member-lifecycle";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import type { ObservedSsoSignIn } from "../feature";
import type { ScopeQueryRunner } from "../scope";
import {
  CLAIM_VALUES_RECORDED_PER_SIGN_IN,
  claimCaptureListener,
  GROUP_CLAIM_MISSING_ACTION,
  groupClaimMissingReason,
} from "./claims";
import { groupMappingPort } from "./index";
import { desiredRole, type MappingForMember, reconcileMember } from "./reconcile";
import type { GroupMappingDeps } from "./store";
import { CLAIM_VALUE_RETENTION_DAYS, startSweep, sweepGroupMappings, withGroupAttribute } from "./sweep";

const ORG = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-000000000002";
const TEAM_A = "00000000-0000-4000-8000-0000000000a1";
const TEAM_B = "00000000-0000-4000-8000-0000000000b1";
const PROVIDER_ROW = "00000000-0000-4000-8000-0000000000c1";

const dialect = new PgDialect();

/** One statement the code ran: its SQL text and parameters. */
interface Ran {
  text: string;
  params: unknown[];
}

/** Answers one statement, or undefined to let the next handler try. */
type Handler = (ran: Ran) => unknown[] | undefined;

/** A scripted database: each statement is answered by the first handler that recognises it. */
function scriptedDb(handlers: Handler[]) {
  const ran: Ran[] = [];
  const execute = async (query: SQL): Promise<unknown[]> => {
    const compiled = dialect.sqlToQuery(query);
    const entry = { text: compiled.sql.replace(/\s+/g, " ").trim(), params: compiled.params };
    ran.push(entry);
    for (const handler of handlers) {
      const rows = handler(entry);
      if (rows !== undefined) return rows;
    }
    return [];
  };
  const runner: ScopeQueryRunner = { execute };
  return {
    ran,
    db: { execute, transaction: async <T>(run: (tx: ScopeQueryRunner) => Promise<T>): Promise<T> => run(runner) },
  };
}

/** A handler for statements whose text contains `fragment`. */
function on(fragment: string, rows: unknown[]): Handler {
  return (ran) => (ran.text.includes(fragment) ? rows : undefined);
}

/** The community baseline with `groupMapping` set as given. */
function entitlements(groupMapping: boolean): Entitlements {
  return { ...COMMUNITY_ENTITLEMENTS, groupMapping };
}

const ok = <T>(value: T): MemberLifecycleOutcome<T> => ({ ok: true, value });

/** Lifecycle fakes that succeed and change something. */
function fakeMembers() {
  return {
    addTeamMember: vi.fn(async () => ok({ added: true })),
    removeTeamMember: vi.fn(async () => ok({ removed: true })),
    setMemberRole: vi.fn(async () => ok({ previousRole: "member", changed: true })),
  };
}

/** Deps over a scripted database. */
function depsWith(handlers: Handler[], entitled = true) {
  const scripted = scriptedDb(handlers);
  const members = fakeMembers();
  const recordActivity = vi.fn();
  const deps: GroupMappingDeps = {
    db: scripted.db,
    members,
    resolveEntitlements: async () => entitlements(entitled),
    recordActivity,
  };
  return { deps, members, recordActivity, ran: scripted.ran };
}

/** The member row, the policy row and the mappings for one reconcile. */
function memberState(opts: {
  role?: string;
  status?: string;
  source?: string;
  mappings?: { id: string; team_id: string | null; member_role: string | null; applies: boolean }[];
  roleBefore?: string | null;
}): Handler[] {
  return [
    on("select role, status from member", [{ role: opts.role ?? "member", status: opts.status ?? "active" }]),
    on("select group_source from org_sign_in_policy", [{ group_source: opts.source ?? "sso_claim" }]),
    on("from idp_group_mapping m", opts.mappings ?? []),
    on("select role_before from idp_managed_member_role", opts.roleBefore ? [{ role_before: opts.roleBefore }] : []),
    on("insert into idp_managed_member_role", [{ role_before: opts.role ?? "member" }]),
  ];
}

describe("desiredRole", () => {
  const m = (memberRole: MappingForMember["memberRole"], applies: boolean): MappingForMember => ({
    id: "m",
    teamId: null,
    memberRole,
    applies,
  });

  it("is the highest of admin > member among the mappings that apply", () => {
    expect(desiredRole([m("member", true), m("admin", true)])).toBe("admin");
    expect(desiredRole([m("admin", false), m("member", true)])).toBe("member");
  });

  it("is null when no role mapping applies", () => {
    expect(desiredRole([m("admin", false), { id: "t", teamId: TEAM_A, memberRole: null, applies: true }])).toBeNull();
  });
});

describe("reconcileMember", () => {
  it("refuses an organization without the groupMapping entitlement and reads nothing else", async () => {
    const { deps, members, ran } = depsWith(memberState({}), false);
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "not-entitled", capability: "groupMapping", message: expect.any(String) },
    });
    expect(ran).toEqual([]);
    expect(Object.values(members).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });

  it("never touches an owner, and drops a stale provenance row", async () => {
    const { deps, members, ran } = depsWith(
      memberState({
        role: "owner",
        mappings: [{ id: "m1", team_id: TEAM_A, member_role: null, applies: false }],
      }),
    );
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(result).toEqual({ ok: true, value: { teamsAdded: [], teamsRemoved: [], roleSet: null } });
    expect(Object.values(members).every((fn) => fn.mock.calls.length === 0)).toBe(true);
    expect(ran.some((r) => r.text.startsWith("delete from idp_managed_member_role"))).toBe(true);
    expect(ran.some((r) => r.text.includes("from idp_group_mapping"))).toBe(false);
  });

  it("treats a comma-listed role containing owner as an owner", async () => {
    const { deps, members } = depsWith(memberState({ role: "admin,owner" }));
    await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(members.setMemberRole).not.toHaveBeenCalled();
  });

  it("leaves a suspended member and a non-member alone", async () => {
    const suspended = depsWith(memberState({ status: "suspended" }));
    expect(await reconcileMember(suspended.deps, { organizationId: ORG, userId: USER })).toEqual({
      ok: true,
      value: { teamsAdded: [], teamsRemoved: [], roleSet: null },
    });
    const none = depsWith([on("select role, status from member", [])]);
    await reconcileMember(none.deps, { organizationId: ORG, userId: USER });
    expect(Object.values(none.members).every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });

  it("puts the member on the linked team of a group they are in and takes them off one they are not", async () => {
    const { deps, members } = depsWith(
      memberState({
        mappings: [
          { id: "m1", team_id: TEAM_A, member_role: null, applies: true },
          { id: "m2", team_id: TEAM_B, member_role: null, applies: false },
        ],
      }),
    );
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(members.addTeamMember).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, userId: USER, teamId: TEAM_A }));
    expect(members.removeTeamMember).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, userId: USER, teamId: TEAM_B }));
    expect(result).toEqual({ ok: true, value: { teamsAdded: [TEAM_A], teamsRemoved: [TEAM_B], roleSet: null } });
  });

  it("an unmapped group grants nothing: no mapping applies, nothing is written", async () => {
    const { deps, members, ran } = depsWith(memberState({ mappings: [] }));
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(result).toEqual({ ok: true, value: { teamsAdded: [], teamsRemoved: [], roleSet: null } });
    expect(Object.values(members).every((fn) => fn.mock.calls.length === 0)).toBe(true);
    expect(ran.some((r) => /^(insert|update|delete)/.test(r.text))).toBe(false);
  });

  it("writes the highest applying role, recording the role held before", async () => {
    const { deps, members, ran } = depsWith(
      memberState({
        role: "member",
        mappings: [
          { id: "m1", team_id: null, member_role: "member", applies: true },
          { id: "m2", team_id: null, member_role: "admin", applies: true },
        ],
      }),
    );
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    const insert = ran.find((r) => r.text.startsWith("insert into idp_managed_member_role"));
    expect(insert?.params).toEqual([ORG, USER, "member", "admin"]);
    expect(members.setMemberRole).toHaveBeenCalledWith(expect.objectContaining({ role: "admin" }));
    expect(result.ok && result.value.roleSet).toBe("admin");
  });

  it("reverts a hand change of a mapped member's role", async () => {
    // The mapping says admin; someone changed the member to `member` by hand since.
    const { deps, members, ran } = depsWith(
      memberState({
        role: "member",
        roleBefore: "member",
        mappings: [{ id: "m1", team_id: null, member_role: "admin", applies: true }],
      }),
    );
    await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(members.setMemberRole).toHaveBeenCalledWith(expect.objectContaining({ role: "admin" }));
    // The provenance row is kept as it was: the role to restore is still the original one.
    expect(ran.some((r) => r.text.startsWith("insert into idp_managed_member_role"))).toBe(false);
  });

  it("restores role_before when no role mapping applies any more, and drops the provenance row", async () => {
    const { deps, members, ran } = depsWith(
      memberState({
        role: "admin",
        roleBefore: "member",
        mappings: [{ id: "m1", team_id: null, member_role: "admin", applies: false }],
      }),
    );
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    expect(members.setMemberRole).toHaveBeenCalledWith(expect.objectContaining({ role: "member" }));
    expect(ran.some((r) => r.text.startsWith("delete from idp_managed_member_role"))).toBe(true);
    expect(result.ok && result.value.roleSet).toBe("member");
  });

  it("drops a provenance row it just wrote when the role write is refused", async () => {
    const { deps, members, ran } = depsWith(
      memberState({ role: "member", mappings: [{ id: "m1", team_id: null, member_role: "admin", applies: true }] }),
    );
    members.setMemberRole.mockResolvedValueOnce({
      ok: false,
      refusal: { kind: "conflict", message: "refused" },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await reconcileMember(deps, { organizationId: ORG, userId: USER });
    warn.mockRestore();
    expect(result.ok && result.value.roleSet).toBeNull();
    expect(ran.some((r) => r.text.startsWith("delete from idp_managed_member_role"))).toBe(true);
  });

  it("reads mappings with the org's group source, so the other kind's groups apply to nobody", async () => {
    const { deps, ran } = depsWith(memberState({ source: "scim" }));
    await reconcileMember(deps, { organizationId: ORG, userId: USER });
    const read = ran.find((r) => r.text.includes("from idp_group_mapping m"));
    expect(read?.params).toContain("scim");
  });
});

describe("the identity group port", () => {
  it("answers isTeamManaged from whether a mapping links the team, without the entitlement", async () => {
    const linked = depsWith([on("from idp_group_mapping where org_id", [{ linked: 1 }])], false);
    expect(await groupMappingPort(linked.deps).isTeamManaged({ organizationId: ORG, teamId: TEAM_A })).toBe(true);
    const free = depsWith([], false);
    expect(await groupMappingPort(free.deps).isTeamManaged({ organizationId: ORG, teamId: TEAM_A })).toBe(false);
  });
});

describe("claim capture", () => {
  const signIn = (groups: readonly string[] | null): ObservedSsoSignIn => ({
    userId: USER,
    sessionId: "s1",
    organizationId: ORG,
    providerId: "acme",
    ssoProviderRowId: PROVIDER_ROW,
    protocol: "saml",
    groupClaim: "groups",
    groups,
    amr: null,
    authnContextClassRef: null,
  });

  it("ignores claims unless the org's group source is sso_claim", async () => {
    const { deps, ran } = depsWith([on("select group_source", [{ group_source: "scim" }])]);
    const reconcile = vi.fn(async () => undefined);
    await claimCaptureListener(deps, reconcile)(signIn(["g1"]));
    expect(reconcile).not.toHaveBeenCalled();
    expect(ran.some((r) => r.text.includes("idp_claim_group_member"))).toBe(false);
  });

  it("replaces the provider's rows with the exact values carried, then reconciles", async () => {
    const { deps, ran } = depsWith([on("select group_source", [{ group_source: "sso_claim" }])]);
    const reconcile = vi.fn(async () => undefined);
    await claimCaptureListener(deps, reconcile)(signIn(["Eng-OID", "Eng-OID", "ops"]));
    const del = ran.findIndex((r) => r.text.startsWith("delete from idp_claim_group_member"));
    const ins = ran.findIndex((r) => r.text.startsWith("insert into idp_claim_group_member"));
    expect(del).toBeGreaterThanOrEqual(0);
    expect(ins).toBeGreaterThan(del);
    // Matched exactly: the values go in as given (deduplicated), never lowered or trimmed.
    expect(ran[ins]?.text).toContain("g.claim_value in (");
    expect(ran[ins]?.text).not.toMatch(/lower\(|ilike/i);
    expect(ran[ins]?.params).toEqual(expect.arrayContaining(["Eng-OID", "ops"]));
    expect(ran[ins]?.params).not.toContain("eng-oid");
    expect(reconcile).toHaveBeenCalledWith({ organizationId: ORG, userId: USER });
  });

  it("records each value the sign-in carried as seen, values only and before the memberships (#8651 Q7)", async () => {
    const { deps, ran } = depsWith([on("select group_source", [{ group_source: "sso_claim" }])]);
    await claimCaptureListener(deps, vi.fn(async () => undefined))(signIn(["Eng-OID", "Eng-OID", "unmapped-value"]));
    const seen = ran.findIndex((r) => r.text.startsWith("insert into idp_claim_value_seen"));
    const members = ran.findIndex((r) => r.text.startsWith("insert into idp_claim_group_member"));
    expect(seen).toBeGreaterThanOrEqual(0);
    expect(members).toBeGreaterThan(seen);
    // A value no claim group reads is recorded too: that is the point, the admin picks from it.
    expect(ran[seen]?.params).toEqual([ORG, PROVIDER_ROW, "Eng-OID", "unmapped-value"]);
    // No user, no count of users: the statement names only the org, the provider and the values.
    expect(ran[seen]?.params).not.toContain(USER);
    expect(ran[seen]?.text).toContain("on conflict (sso_provider_id, claim_value) do update set last_seen_at = now()");
  });

  it("records at most CLAIM_VALUES_RECORDED_PER_SIGN_IN values of one sign-in, and none without the claim", async () => {
    const many = Array.from({ length: CLAIM_VALUES_RECORDED_PER_SIGN_IN + 50 }, (_, i) => `g-${i}`);
    const first = depsWith([on("select group_source", [{ group_source: "sso_claim" }])]);
    await claimCaptureListener(first.deps, vi.fn(async () => undefined))(signIn(many));
    const seen = first.ran.find((r) => r.text.startsWith("insert into idp_claim_value_seen"));
    expect(seen?.params).toHaveLength(2 + CLAIM_VALUES_RECORDED_PER_SIGN_IN);

    const second = depsWith([on("select group_source", [{ group_source: "sso_claim" }])]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await claimCaptureListener(second.deps, vi.fn(async () => undefined))(signIn(null));
    warn.mockRestore();
    expect(second.ran.some((r) => r.text.startsWith("insert into idp_claim_value_seen"))).toBe(false);
  });

  it("records a sign-in without the claim (Entra overage) and clears the rows instead of guessing", async () => {
    const { deps, ran, recordActivity } = depsWith([on("select group_source", [{ group_source: "sso_claim" }])]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await claimCaptureListener(deps, vi.fn(async () => undefined))(signIn(null));
    warn.mockRestore();
    expect(recordActivity).toHaveBeenCalledWith(
      { userId: USER, orgId: ORG },
      GROUP_CLAIM_MISSING_ACTION,
      { type: "sso_provider", id: PROVIDER_ROW },
      { decision: false, reason: groupClaimMissingReason({ groupClaim: "groups", protocol: "saml" }) },
    );
    expect(groupClaimMissingReason({ groupClaim: "groups", protocol: "saml" })).toContain("150");
    expect(groupClaimMissingReason({ groupClaim: "groups", protocol: "oidc" })).toContain("200");
    expect(ran.some((r) => r.text.startsWith("delete from idp_claim_group_member"))).toBe(true);
    expect(ran.some((r) => r.text.startsWith("insert into idp_claim_group_member"))).toBe(false);
  });
});

describe("withGroupAttribute", () => {
  it("adds mapping.extraFields[claim] = claim and keeps every other member", () => {
    const next = withGroupAttribute(JSON.stringify({ cert: "c", mapping: { email: "mail" } }), "groups");
    expect(next === null ? null : JSON.parse(next)).toEqual({
      cert: "c",
      mapping: { email: "mail", extraFields: { groups: "groups" } },
    });
  });

  it("answers null when the config already carries it, is unreadable, or the claim is reserved", () => {
    expect(withGroupAttribute(JSON.stringify({ mapping: { extraFields: { groups: "groups" } } }), "groups")).toBeNull();
    expect(withGroupAttribute("{not json", "groups")).toBeNull();
    expect(withGroupAttribute(JSON.stringify({}), "email")).toBeNull();
  });
});

describe("the sweep", () => {
  it("forgets claim values no sign-in has carried for the retention window (#8651 Q7)", async () => {
    const { deps, ran } = depsWith([on("pg_try_advisory_xact_lock", [{ locked: true }]), on("union", [])]);
    await sweepGroupMappings(deps, vi.fn(async () => undefined));
    const prune = ran.find((r) => r.text.startsWith("delete from idp_claim_value_seen"));
    expect(prune?.text).toContain("last_seen_at < now() - make_interval(days =>");
    expect(prune?.params).toEqual([CLAIM_VALUE_RETENTION_DAYS]);
  });

  it("skips its turn when another process holds the sweep", async () => {
    const { deps } = depsWith([on("pg_try_advisory_xact_lock", [{ locked: false }])]);
    const reconcile = vi.fn(async () => undefined);
    expect(await sweepGroupMappings(deps, reconcile)).toBeNull();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("reconciles every active member of every entitled org, and counts a failure without stopping", async () => {
    const OTHER = "00000000-0000-4000-8000-000000000009";
    const scripted = scriptedDb([
      on("pg_try_advisory_xact_lock", [{ locked: true }]),
      on("union", [{ org_id: ORG }, { org_id: OTHER }]),
      on("from sso_provider sp", []),
      (ran) => (ran.text.includes("from member") && ran.params.includes(ORG) ? [{ user_id: "u1" }, { user_id: "u2" }] : undefined),
    ]);
    const deps: GroupMappingDeps = {
      db: scripted.db,
      members: fakeMembers(),
      resolveEntitlements: async (orgId) => entitlements(orgId === ORG),
      recordActivity: vi.fn(),
    };
    const reconcile = vi.fn(async (ref: { userId: string }) => {
      if (ref.userId === "u2") throw new Error("boom");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const report = await sweepGroupMappings(deps, reconcile);
    error.mockRestore();
    expect(report).toEqual({ organizations: 1, members: 1, failed: 1 });
    expect(reconcile.mock.calls.map(([ref]) => ref)).toEqual([
      { organizationId: ORG, userId: "u1" },
      { organizationId: ORG, userId: "u2" },
    ]);
  });
});

describe("startSweep", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs once at start, then daily, and its stop waits for a run in flight", async () => {
    let release: () => void = () => undefined;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const stop = startSweep(run);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = Promise.resolve(stop()).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not start a second run while one is in flight", async () => {
    const run = vi.fn(() => new Promise<void>(() => undefined));
    const stop = startSweep(run);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
    expect(run).toHaveBeenCalledTimes(1);
    void stop;
  });
});
