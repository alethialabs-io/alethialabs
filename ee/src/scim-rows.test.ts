// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// EDN-E11 — the SCIM module's typed row reads (scim/rows.ts) and the bearer check the owner-immunity
// answer rests on (scim/oauth.ts `authenticatedConnectionId`). scim/scim.test.ts drives these through
// the module's decisions, which only ever hand them well-formed rows; this file pins what they do with
// a row of the wrong shape. The module's own rule is that such a row THROWS: folding a broken read
// into "no row" is how a refusal turns into a grant.

import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { authenticatedConnectionId } from "./scim/oauth";
import { bool, date, int, isUuid, type ScimQueryRunner, str, strOrNull } from "./scim/rows";

const WHAT = "test read";

describe("scim rows — a row that is not an object", () => {
  it.each([
    ["str", () => str(null, "c", WHAT)],
    ["strOrNull", () => strOrNull("row", "c", WHAT)],
    ["bool", () => bool(undefined, "c", WHAT)],
    ["int", () => int(7, "c", WHAT)],
    ["date", () => date(null, "c", WHAT)],
  ])("%s throws, naming the read", (_name, read) => {
    expect(read).toThrow("scim: test read returned a non-object row");
  });
});

describe("scim rows — columns", () => {
  it("str reads text and refuses anything else", () => {
    expect(str({ c: "x" }, "c", WHAT)).toBe("x");
    expect(() => str({ c: 1 }, "c", WHAT)).toThrow('row has no string "c"');
    expect(() => str({}, "c", WHAT)).toThrow('row has no string "c"');
  });

  it("strOrNull reads SQL NULL and an absent column as null, and refuses a non-string", () => {
    expect(strOrNull({ c: null }, "c", WHAT)).toBeNull();
    expect(strOrNull({}, "c", WHAT)).toBeNull();
    expect(strOrNull({ c: "x" }, "c", WHAT)).toBe("x");
    expect(() => strOrNull({ c: false }, "c", WHAT)).toThrow('row has no string "c"');
  });

  it("bool reads a boolean and refuses Postgres' text spelling of one", () => {
    expect(bool({ c: true }, "c", WHAT)).toBe(true);
    expect(() => bool({ c: "t" }, "c", WHAT)).toThrow('row has no boolean "c"');
  });

  it("int reads a number or postgres-js' bigint-as-text, and refuses a fraction or garbage", () => {
    expect(int({ c: 3 }, "c", WHAT)).toBe(3);
    expect(int({ c: "42" }, "c", WHAT)).toBe(42);
    expect(() => int({ c: 1.5 }, "c", WHAT)).toThrow('row has no integer "c"');
    expect(() => int({ c: "many" }, "c", WHAT)).toThrow('row has no integer "c"');
    expect(() => int({ c: null }, "c", WHAT)).toThrow('row has no integer "c"');
  });

  it("date reads a Date or a timestamp string, and refuses an unparseable one", () => {
    const at = new Date("2027-01-01T00:00:00Z");
    expect(date({ c: at }, "c", WHAT)).toBe(at);
    expect(date({ c: "2027-01-01T00:00:00Z" }, "c", WHAT).getTime()).toBe(at.getTime());
    expect(() => date({ c: "not a date" }, "c", WHAT)).toThrow('row has no timestamp "c"');
    expect(() => date({ c: 0 }, "c", WHAT)).toThrow('row has no timestamp "c"');
  });

  it("isUuid accepts a UUID in either case and nothing else", () => {
    expect(isUuid("0000000A-0000-4000-8000-00000000000b")).toBe(true);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isUuid("00000000-0000-4000-8000-0000000000001")).toBe(false);
  });
});

describe("authenticatedConnectionId — what the 409 is answered to", () => {
  /** A database that holds no credential at all, recording whether it was asked. */
  function emptyDb(): ScimQueryRunner & { asked: number } {
    const db = {
      asked: 0,
      async execute(_query: SQL): Promise<unknown[]> {
        db.asked += 1;
        return [];
      },
    };
    return db;
  }

  it.each([
    ["no header", undefined],
    ["a null header", null],
    ["a non-bearer scheme", "Basic dXNlcjpwYXNz"],
    ["an empty bearer", "Bearer    "],
  ])("answers null for %s, without reading a credential", async (_name, header) => {
    const db = emptyDb();
    expect(await authenticatedConnectionId(db, "instance-secret", header)).toBeNull();
    expect(db.asked).toBe(0);
  });

  it("answers null for a bearer that is neither a managed token nor an access token", async () => {
    expect(await authenticatedConnectionId(emptyDb(), "instance-secret", "Bearer not-a-token")).toBeNull();
  });
});
