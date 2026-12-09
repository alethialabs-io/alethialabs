// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// EDN-E11 — the second-factor store's SQL half (session-policy/store.ts), against a scripted
// database. The rules in second-factor, policy-write and gate are tested over the in-memory store;
// this file covers what those tests cannot reach: how each statement's rows are read back, and the
// refusal to hand the keyring something that only looks like a sealed envelope. Whether the SQL is
// right against real Postgres stays with tests/integration/second-factor-* in the console.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { EncryptedSecret } from "@/types/jsonb.types";
import type { ScopeQueryRunner } from "./scope";
import { parseSealedSeed, sqlSessionPolicyStore } from "./session-policy/store";
import { TOTP_PERIOD_SECONDS } from "./session-policy/totp";

const dialect = new PgDialect();

/** One statement the store ran: its SQL text, whitespace-collapsed, and its parameters. */
interface Ran {
  text: string;
  params: unknown[];
}

/** A runner that records every statement and answers each with `rows` (or the next queued set). */
function scripted(...answers: unknown[][]): { db: ScopeQueryRunner; ran: Ran[] } {
  const ran: Ran[] = [];
  const queue = [...answers];
  return {
    ran,
    db: {
      async execute(query: SQL): Promise<unknown[]> {
        const compiled = dialect.sqlToQuery(query);
        ran.push({ text: compiled.sql.replace(/\s+/g, " ").trim(), params: compiled.params });
        return queue.shift() ?? [];
      },
    },
  };
}

const SEED: EncryptedSecret = { v: 1, kid: "k1", iv: "aXY=", tag: "dGFn", data: "ZGF0YQ==" };

/** A `user_second_factor` row as readFactor selects it. */
function factorRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "f-1",
    secret: JSON.stringify(SEED),
    verified: true,
    codes_left: 8,
    locked: false,
    last_used_step: 1234,
    ...overrides,
  };
}

describe("parseSealedSeed", () => {
  it("reads a sealed envelope, keeping its key id", () => {
    expect(parseSealedSeed(JSON.stringify(SEED))).toEqual(SEED);
  });

  it("reads a legacy envelope with no key id, and adds none", () => {
    const parsed = parseSealedSeed(JSON.stringify({ v: 1, iv: "a", tag: "b", data: "c" }));
    expect(parsed).toEqual({ v: 1, iv: "a", tag: "b", data: "c" });
    expect("kid" in parsed).toBe(false);
  });

  it("drops a key id that is not text rather than passing it to the keyring", () => {
    expect(parseSealedSeed(JSON.stringify({ ...SEED, kid: 7 }))).toEqual({ v: 1, iv: "aXY=", tag: "dGFn", data: "ZGF0YQ==" });
  });

  it.each([
    ["null", "null"],
    ["a string", JSON.stringify("sealed")],
    ["a missing field", JSON.stringify({ v: 1, iv: "a", tag: "b" })],
    ["a version that is not a number", JSON.stringify({ v: "1", iv: "a", tag: "b", data: "c" })],
  ])("refuses %s", (_name, json) => {
    expect(() => parseSealedSeed(json)).toThrow("the seed is not an envelope");
  });
});

describe("sqlSessionPolicyStore — reading rows back", () => {
  it("readFactor maps the row, unsealing nothing", async () => {
    const { db, ran } = scripted([factorRow()]);
    const factor = await sqlSessionPolicyStore(db).readFactor("u-1");
    expect(factor).toEqual({
      id: "f-1",
      sealedSeed: SEED,
      verified: true,
      recoveryCodesLeft: 8,
      locked: false,
      lastUsedStep: 1234,
    });
    expect(ran[0].text).toContain("from user_second_factor");
    expect(ran[0].params).toContain("u-1");
  });

  it("readFactor carries a never-used factor's step as null", async () => {
    const { db } = scripted([factorRow({ last_used_step: null, verified: false })]);
    const factor = await sqlSessionPolicyStore(db).readFactor("u-1");
    expect(factor?.lastUsedStep).toBeNull();
    expect(factor?.verified).toBe(false);
  });

  it("readFactor answers null when the person has no factor", async () => {
    const { db } = scripted([]);
    expect(await sqlSessionPolicyStore(db).readFactor("u-1")).toBeNull();
  });

  it.each([
    ["a missing column", { codes_left: undefined }, 'row has no "codes_left"'],
    ["a non-boolean flag", { verified: "t" }, '"verified" is not a boolean'],
    ["a non-text id", { id: 42 }, '"id" is not text'],
    ["a fractional count", { codes_left: 1.5 }, '"codes_left" is not an integer'],
    ["a step that is text", { last_used_step: "12" }, '"last_used_step" is not an integer'],
  ])("readFactor throws on %s rather than guessing", async (_name, overrides, message) => {
    const row = factorRow(overrides);
    for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete row[key];
    const { db } = scripted([row]);
    await expect(sqlSessionPolicyStore(db).readFactor("u-1")).rejects.toThrow(message);
  });

  it("readFactor throws when the row is not an object at all", async () => {
    const { db } = scripted([null]);
    await expect(sqlSessionPolicyStore(db).readFactor("u-1")).rejects.toThrow('row has no "id"');
  });

  it("consumeRecoveryCode answers the codes left, or null when the code was not there", async () => {
    const used = scripted([{ codes_left: 7 }]);
    expect(await sqlSessionPolicyStore(used.db).consumeRecoveryCode("f-1", "h")).toBe(7);
    expect(used.ran[0].text).toContain("array_remove(recovery_code_hashes");

    const absent = scripted([]);
    expect(await sqlSessionPolicyStore(absent.db).consumeRecoveryCode("f-1", "h")).toBeNull();
  });

  it("sessionProvedFactor is false for an unknown session and follows the row otherwise", async () => {
    expect(await sqlSessionPolicyStore(scripted([]).db).sessionProvedFactor("s-1")).toBe(false);
    expect(await sqlSessionPolicyStore(scripted([{ proved: true }]).db).sessionProvedFactor("s-1")).toBe(true);
    expect(await sqlSessionPolicyStore(scripted([{ proved: false }]).db).sessionProvedFactor("s-1")).toBe(false);
  });

  it("heldFactors reads both flags", async () => {
    const { db } = scripted([{ totp: true, passkey: false }]);
    expect(await sqlSessionPolicyStore(db).heldFactors("u-1")).toEqual({ totp: true, passkey: false });
  });

  it.each([
    ["startEnrolment", (s: ReturnType<typeof sqlSessionPolicyStore>) => s.startEnrolment("u-1", SEED)],
    ["confirmEnrolment", (s: ReturnType<typeof sqlSessionPolicyStore>) => s.confirmEnrolment("f-1", 10, ["a"])],
    ["acceptCode", (s: ReturnType<typeof sqlSessionPolicyStore>) => s.acceptCode("f-1", 10)],
    ["isOrgSsoProvider", (s: ReturnType<typeof sqlSessionPolicyStore>) => s.isOrgSsoProvider("p-1", "o-1")],
    ["isActiveOwner", (s: ReturnType<typeof sqlSessionPolicyStore>) => s.isActiveOwner("o-1", "u-1")],
  ])("%s answers true only when the statement returned a row", async (_name, call) => {
    expect(await call(sqlSessionPolicyStore(scripted([{ id: "x" }]).db))).toBe(true);
    expect(await call(sqlSessionPolicyStore(scripted([]).db))).toBe(false);
  });
});

describe("sqlSessionPolicyStore — the statements and their guarantees", () => {
  it("startEnrolment stores the envelope as JSON and never replaces a confirmed factor", async () => {
    const { db, ran } = scripted([]);
    await sqlSessionPolicyStore(db).startEnrolment("u-1", SEED);
    expect(ran[0].text).toContain("where user_second_factor.verified_at is null");
    expect(ran[0].params).toContain(JSON.stringify(SEED));
  });

  it("acceptCode moves the clock forward only past the last accepted step", async () => {
    const { db, ran } = scripted([]);
    await sqlSessionPolicyStore(db).acceptCode("f-1", 99);
    expect(ran[0].text).toContain("last_used_at is null or last_used_at < to_timestamp(");
    expect(ran[0].params).toContain(99 * TOTP_PERIOD_SECONDS);
  });

  it("confirmEnrolment writes the first recovery codes as a text array", async () => {
    const { db, ran } = scripted([]);
    await sqlSessionPolicyStore(db).confirmEnrolment("f-1", 5, ["h1", "h2"]);
    expect(ran[0].text).toContain("array[$");
    expect(ran[0].text).toContain("]::text[]");
    expect(ran[0].params).toEqual(expect.arrayContaining(["h1", "h2", 5 * TOTP_PERIOD_SECONDS, "f-1"]));
  });

  it("replaceRecoveryCodes with no codes writes an empty array, not a malformed one", async () => {
    const { db, ran } = scripted([]);
    await sqlSessionPolicyStore(db).replaceRecoveryCodes("f-1", []);
    expect(ran[0].text).toContain("recovery_code_hashes = '{}'::text[]");
    expect(ran[0].text).toContain("verified_at is not null");
  });

  it("recordFailure locks at the attempt limit, in one statement", async () => {
    const { db, ran } = scripted([]);
    await sqlSessionPolicyStore(db).recordFailure("f-1");
    expect(ran).toHaveLength(1);
    expect(ran[0].text).toContain("make_interval(mins =>");
  });

  it("the remaining writes each run exactly one statement scoped to their key", async () => {
    const { db, ran } = scripted();
    const store = sqlSessionPolicyStore(db);
    await store.removeFactor("u-1");
    await store.markSessionVerified("s-1", "u-1", "totp");
    await store.touchSession("s-1");
    await store.recordIdpMfa("s-1", true);
    await store.writePolicy(
      "o-1",
      {
        requireSecondFactor: true,
        secondFactorPhishingResistantOnly: false,
        requireIdpMfaClaim: false,
        sessionMaxAgeMinutes: 600,
        sessionIdleMinutes: null,
      },
      "u-2",
    );
    expect(ran.map((r) => r.text.split(" ").slice(0, 3).join(" "))).toEqual([
      "delete from user_second_factor",
      "update session set",
      "update session set",
      "update session set",
      "insert into org_sign_in_policy",
    ]);
    expect(ran[1].params).toEqual(["totp", "s-1", "u-1"]);
    expect(ran[2].text).toContain("interval '1 minute'");
    expect(ran[3].params).toEqual([true, "s-1"]);
    expect(ran[4].params).toEqual(["o-1", true, false, false, 600, null, "u-2"]);
  });
});
