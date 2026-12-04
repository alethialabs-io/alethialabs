// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// G7 (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md) for the custom roles port (./index): every
// operation refuses when its organization lacks `customRoles` and proceeds when it holds it.
//
// The table is typed over `CustomRolesPortOperation`, so an operation added to `CustomRolesPort`
// does not compile until it has a case here. The cases are also checked against the port the
// module BUILDS, so an operation the implementation grows without the interface is caught at run
// time. The statements are rendered by drizzle's Postgres dialect, so what is asserted is the SQL
// and the parameters the database receives, not this file's model of them.
//
// The real statements against a real database are proven by the console's integration suite
// (apps/console/tests/integration/roles-authz.test.ts), which runs with this package loaded.

import {
  CUSTOM_ROLES_PORT_OPERATIONS,
  type CustomRolesPortContext,
  type CustomRolesPortOperation,
  type PortResult,
} from "@alethia/enterprise-api";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import {
  CUSTOM_ROLE_NOT_FOUND_MESSAGE,
  CUSTOM_ROLES_CAPABILITY,
  CUSTOM_ROLES_NOT_ENTITLED_MESSAGE,
  type CustomRolesPortDeps,
  customRolesPort,
  sanitizePermissionKeys,
} from ".";

const ORG = "22222222-2222-4222-8222-222222222222";
const OTHER_ORG = "33333333-3333-4333-8333-333333333333";
const ROLE = "44444444-4444-4444-8444-444444444444";
const NEW_ROLE = "55555555-5555-4555-8555-555555555555";

/** The registry's keys, as the console hands them over. */
const KNOWN: ReadonlySet<string> = new Set(["org:view", "project:view", "project:create", "billing:manage_billing"]);

/** Every switch off; the cases turn `customRoles` on for the organizations they name. */
const NO_PLAN: Entitlements = {
  organizations: false,
  teams: false,
  sso: false,
  customRoles: false,
  activityExport: false,
  alerting: false,
  advancedAlerting: false,
  byoRunners: false,
  managedPools: false,
  agentPolicy: false,
  enforcedSso: false,
  scim: false,
  groupMapping: false,
  auditStream: false,
  sessionPolicy: false,
  requireSecondFactor: false,
  quotas: {
    maxConcurrentJobs: 2,
    priorityLevel: 0,
    includedRunnerMinutes: 200,
    activityRetentionDays: 7,
  },
};

/** One statement as the database receives it. */
interface Statement {
  sql: string;
  params: unknown[];
}

const dialect = new PgDialect();

/**
 * The port's dependencies over a database that holds one custom role, {@link ROLE}, in {@link ORG}
 * (unless `roleExists` is false), recording every statement. `entitled` lists the organizations
 * that hold `customRoles`.
 */
function deps(opts: { entitled: string[]; roleExists?: boolean }) {
  const statements: Statement[] = [];
  const roleExists = opts.roleExists ?? true;
  const d: CustomRolesPortDeps = {
    db: {
      execute: async (query: SQL): Promise<unknown[]> => {
        const rendered = dialect.sqlToQuery(query);
        statements.push({ sql: rendered.sql.replace(/\s+/g, " "), params: rendered.params });
        const text = rendered.sql;
        if (text.startsWith("insert into role ")) return [{ id: NEW_ROLE, name: rendered.params[1], description: rendered.params[2] }];
        if (text.startsWith("select id from role")) return roleExists ? [{ id: ROLE }] : [];
        if (text.startsWith("delete from role ")) return roleExists ? [{ name: "Auditors" }] : [];
        return [];
      },
    },
    resolveEntitlements: async (orgId: string): Promise<Entitlements> => ({
      ...NO_PLAN,
      customRoles: opts.entitled.includes(orgId),
    }),
  };
  return { deps: d, statements };
}

/** A context over {@link KNOWN} whose ceiling admits every key unless `ceiling` refuses. */
function context(ceiling: (keys: readonly string[]) => Promise<void> = async () => undefined) {
  const assertWithinCeiling = vi.fn(ceiling);
  const ctx: CustomRolesPortContext = { knownPermissionKeys: KNOWN, assertWithinCeiling };
  return { ctx, assertWithinCeiling };
}

/** How one operation is called, for the organization `orgId`. */
type Call = (
  port: ReturnType<typeof customRolesPort>,
  ctx: CustomRolesPortContext,
  orgId: string,
) => Promise<PortResult<unknown>>;

/** One case per port operation. Typed over every operation: a missing one does not compile. */
const CASES: { readonly [K in CustomRolesPortOperation]: Call } = {
  create: (port, ctx, orgId) =>
    port.create({ organizationId: orgId, name: "Eng", permissionKeys: ["org:view"] }, ctx),
  update: (port, ctx, orgId) =>
    port.update({ organizationId: orgId, roleId: ROLE, name: "Eng", permissionKeys: ["org:view"] }, ctx),
  delete: (port, _ctx, orgId) => port.delete({ organizationId: orgId, roleId: ROLE }),
};

describe("the custom roles port's operations", () => {
  it("are exactly the operations the protocol lists, and the table covers each", () => {
    const built = Object.keys(customRolesPort(deps({ entitled: [] }).deps)).sort();
    expect(built).toEqual([...CUSTOM_ROLES_PORT_OPERATIONS].sort());
    expect(Object.keys(CASES).sort()).toEqual(built);
  });

  it.each([...CUSTOM_ROLES_PORT_OPERATIONS])(
    "%s refuses when the organization lacks `customRoles`, and runs no statement",
    async (operation) => {
      const { deps: d, statements } = deps({ entitled: [OTHER_ORG] });
      const { ctx, assertWithinCeiling } = context();
      const result = await CASES[operation](customRolesPort(d), ctx, ORG);
      expect(result).toEqual({
        ok: false,
        refusal: { reason: "not-entitled", capability: CUSTOM_ROLES_CAPABILITY, message: CUSTOM_ROLES_NOT_ENTITLED_MESSAGE },
      });
      expect(statements).toEqual([]);
      expect(assertWithinCeiling).not.toHaveBeenCalled();
    },
  );

  it.each([...CUSTOM_ROLES_PORT_OPERATIONS])(
    "%s proceeds when the organization holds `customRoles`, writing only that organization's roles",
    async (operation) => {
      const { deps: d, statements } = deps({ entitled: [ORG] });
      const { ctx } = context();
      const result = await CASES[operation](customRolesPort(d), ctx, ORG);
      expect(result.ok).toBe(true);
      expect(statements.length).toBeGreaterThan(0);
      // Every statement on `role` names the organization; `role_permission` rows are keyed by a role
      // id the statement before it bounded to the organization.
      for (const statement of statements) {
        if (/\brole\b/.test(statement.sql.replace(/role_permission/g, ""))) {
          expect(statement.params).toContain(ORG);
        }
      }
      expect(statements.flatMap((s) => s.params)).not.toContain(OTHER_ORG);
    },
  );

  it.each([...CUSTOM_ROLES_PORT_OPERATIONS])("%s refuses a request that names no organization", async (operation) => {
    const { deps: d, statements } = deps({ entitled: [""] });
    const { ctx } = context();
    const result = await CASES[operation](customRolesPort(d), ctx, "");
    expect(result).toMatchObject({ ok: false, refusal: { reason: "not-entitled" } });
    expect(statements).toEqual([]);
  });

  it.each(["create", "update"] as const)(
    "%s holds the filtered keys to the ceiling before any write, and a refusal there writes nothing",
    async (operation) => {
      const { deps: d, statements } = deps({ entitled: [ORG] });
      const denied = new Error("role_exceeds_author_privilege");
      const { ctx, assertWithinCeiling } = context(async () => {
        throw denied;
      });
      await expect(CASES[operation](customRolesPort(d), ctx, ORG)).rejects.toBe(denied);
      expect(assertWithinCeiling).toHaveBeenCalledWith(["org:view"]);
      expect(statements).toEqual([]);
    },
  );
});

describe("create", () => {
  it("stores the role in the organization, not built in, with the known keys once each", async () => {
    const { deps: d, statements } = deps({ entitled: [ORG] });
    const { ctx, assertWithinCeiling } = context();
    const result = await customRolesPort(d).create(
      {
        organizationId: ORG,
        name: "Eng",
        description: "  builds things  ",
        permissionKeys: ["org:view", "org:view", "project:create", "bogus:nope"],
      },
      ctx,
    );
    expect(result).toEqual({
      ok: true,
      value: { id: NEW_ROLE, name: "Eng", description: "builds things", permissionKeys: ["org:view", "project:create"] },
    });
    expect(assertWithinCeiling).toHaveBeenCalledWith(["org:view", "project:create"]);
    expect(statements).toEqual([
      {
        sql: "insert into role (organization_id, name, description, is_builtin) values ($1, $2, $3, false) returning id, name, description",
        params: [ORG, "Eng", "builds things"],
      },
      {
        sql: "insert into role_permission (role_id, permission_key) values ($1, $2), ($3, $4)",
        params: [NEW_ROLE, "org:view", NEW_ROLE, "project:create"],
      },
    ]);
  });

  it("stores no permission rows, and no description, when none are given", async () => {
    const { deps: d, statements } = deps({ entitled: [ORG] });
    const { ctx } = context();
    const result = await customRolesPort(d).create(
      { organizationId: ORG, name: "Empty", description: "   ", permissionKeys: ["bogus:nope"] },
      ctx,
    );
    expect(result).toMatchObject({ ok: true, value: { description: null, permissionKeys: [] } });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.params).toEqual([ORG, "Empty", null]);
  });
});

describe("update", () => {
  it("rewrites the organization's role: its fields, then its whole key set", async () => {
    const { deps: d, statements } = deps({ entitled: [ORG] });
    const { ctx } = context();
    const result = await customRolesPort(d).update(
      { organizationId: ORG, roleId: ROLE, name: "Renamed", permissionKeys: ["project:view", "junk:key"] },
      ctx,
    );
    expect(result).toEqual({
      ok: true,
      value: { id: ROLE, name: "Renamed", description: null, permissionKeys: ["project:view"] },
    });
    expect(statements).toEqual([
      {
        sql: "select id from role where id = $1 and organization_id = $2 and is_builtin = false limit 1",
        params: [ROLE, ORG],
      },
      {
        sql: "update role set name = $1, description = $2 where id = $3 and organization_id = $4 and is_builtin = false",
        params: ["Renamed", null, ROLE, ORG],
      },
      { sql: "delete from role_permission where role_id = $1", params: [ROLE] },
      { sql: "insert into role_permission (role_id, permission_key) values ($1, $2)", params: [ROLE, "project:view"] },
    ]);
  });

  it("answers not-found, after the ceiling and before any write, for a role the organization cannot edit", async () => {
    const { deps: d, statements } = deps({ entitled: [ORG], roleExists: false });
    const { ctx, assertWithinCeiling } = context();
    const result = await customRolesPort(d).update(
      { organizationId: ORG, roleId: ROLE, name: "Eng", permissionKeys: ["org:view"] },
      ctx,
    );
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "not-found", capability: CUSTOM_ROLES_CAPABILITY, message: CUSTOM_ROLE_NOT_FOUND_MESSAGE },
    });
    expect(assertWithinCeiling).toHaveBeenCalledTimes(1);
    expect(statements.map((s) => s.sql.split(" ")[0])).toEqual(["select"]);
  });

  it("clears the key set without inserting when no known key is left", async () => {
    const { deps: d, statements } = deps({ entitled: [ORG] });
    const { ctx } = context();
    await customRolesPort(d).update({ organizationId: ORG, roleId: ROLE, name: "Eng", permissionKeys: ["junk:key"] }, ctx);
    expect(statements.map((s) => s.sql.split(" ").slice(0, 2).join(" "))).toEqual([
      "select id",
      "update role",
      "delete from",
    ]);
  });
});

describe("delete", () => {
  it("deletes only the organization's role that is not built in, and answers its name", async () => {
    const { deps: d, statements } = deps({ entitled: [ORG] });
    const result = await customRolesPort(d).delete({ organizationId: ORG, roleId: ROLE });
    expect(result).toEqual({ ok: true, value: { name: "Auditors" } });
    expect(statements).toEqual([
      {
        sql: "delete from role where id = $1 and organization_id = $2 and is_builtin = false returning name",
        params: [ROLE, ORG],
      },
    ]);
  });

  it("answers a null name when nothing was deleted", async () => {
    const { deps: d } = deps({ entitled: [ORG], roleExists: false });
    expect(await customRolesPort(d).delete({ organizationId: ORG, roleId: ROLE })).toEqual({ ok: true, value: { name: null } });
  });
});

describe("sanitizePermissionKeys", () => {
  it("keeps the known keys once each, in the order first given", () => {
    expect(sanitizePermissionKeys(["project:view", "x", "org:view", "project:view"], KNOWN)).toEqual([
      "project:view",
      "org:view",
    ]);
    expect(sanitizePermissionKeys([], KNOWN)).toEqual([]);
  });
});
