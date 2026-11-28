// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The once-per-person read (lib/gifts/redeem.ts `redeemerRecorded`, #8084): a guest pass is refused
// when a redemption is recorded under ANY of the person's keys — the current Gmail-aware one and the
// one the older normalisation gave — so a redemption recorded before the key changed shape still
// counts. The statement is rendered as Postgres would receive it and its bound values are asserted.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { personKeys } from "@/lib/gifts/codes";
import { redeemerRecorded } from "@/lib/gifts/redeem";

const SECRET = "test-secret-at-least-32-characters-long";
// The console's clients map camelCase fields to snake_case columns (lib/db/index.ts).
const dialect = new PgDialect({ casing: "snake_case" });

/** A transaction whose one select answers `rows`, recording the WHERE it was given. */
function fakeTx(rows: unknown[]) {
	const wheres: SQL[] = [];
	const chain = {
		from: () => chain,
		where: (clause: SQL) => {
			wheres.push(clause);
			return chain;
		},
		limit: async () => rows,
	};
	const select = vi.fn(() => chain);
	return { tx: { select }, wheres, select };
}

describe("redeemerRecorded", () => {
	it("asks for every key the person may be recorded under", async () => {
		const keys = personKeys("Ana.Bell@googlemail.com", SECRET);
		expect(keys?.all).toHaveLength(2);
		const { tx, wheres } = fakeTx([]);
		expect(await redeemerRecorded(tx as never, keys?.all ?? [])).toBe(false);
		expect(wheres).toHaveLength(1);
		const [where] = wheres;
		if (!where) throw new Error("the read gave no WHERE");
		const rendered = dialect.sqlToQuery(where);
		expect(rendered.sql).toMatch(/"person_key" in \(/);
		expect(rendered.params).toEqual(keys?.all);
	});

	it("is true when a row is recorded under any of them", async () => {
		const keys = personKeys("ana.bell@gmail.com", SECRET);
		const { tx } = fakeTx([{ key: keys?.all.at(-1) }]);
		expect(await redeemerRecorded(tx as never, keys?.all ?? [])).toBe(true);
	});

	it("reads nothing for no keys", async () => {
		const { tx, select } = fakeTx([{ key: "x" }]);
		expect(await redeemerRecorded(tx as never, [])).toBe(false);
		expect(select).not.toHaveBeenCalled();
	});
});
