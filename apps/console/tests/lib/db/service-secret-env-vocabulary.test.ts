// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The secret environment variable table (#10684) keeps its closed sets as CHECK constraints generated
// from the lists in lib/db/schema/service-secret-env.ts. This test holds each CHECK to its list. It
// holds the variable-name CHECK to the design contract's own rule, by behaviour. And it holds the
// history trigger's mutable list to the table's columns, so that a column added later has to be
// classified on purpose, as immutable or as mutable.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
	SECRET_ENV_NAME_MAX_LENGTH,
	SECRET_ENV_NAME_PATTERN,
	SECRET_ENV_REF_SQL,
	SECRET_ENV_STORES,
	serviceSecretEnv,
} from "@/lib/db/schema";
import { serviceContractSchema } from "@/lib/validations/design-contract";

const PROGRAMMABLES = join(__dirname, "../../../lib/db/programmables.sql");
const MIGRATIONS = join(__dirname, "../../../lib/db/migrations");

/** The SQL text of a drizzle SQL object, raw chunks joined. */
function sqlText(value: { queryChunks: unknown[] }): string {
	return value.queryChunks.map((c) => (typeof c === "object" && c !== null && "value" in c ? String(c.value) : "")).join("");
}

/** The SQL text of one named CHECK constraint on the table. */
function checkSql(name: string): string {
	const found = getTableConfig(serviceSecretEnv).checks.find((c) => c.name === name);
	if (!found) throw new Error(`no check ${name}`);
	return sqlText(found.value);
}

/** The members of the plpgsql `name CONSTANT text[] := ARRAY[…]` declared inside one function. */
function plpgsqlArray(fn: string, name: string): string[] {
	const sqlFile = readFileSync(PROGRAMMABLES, "utf8");
	const start = sqlFile.indexOf(`FUNCTION public.${fn}()`);
	if (start < 0) throw new Error(`no function ${fn}`);
	const body = sqlFile.slice(start, sqlFile.indexOf("$$;", start));
	const m = new RegExp(`\\b${name} CONSTANT text\\[\\] := ARRAY\\[([^\\]]*)\\]`).exec(body);
	if (!m) throw new Error(`no ${name} in ${fn}`);
	return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** Whether the design contract accepts `name` as a secret environment variable name. */
function contractAccepts(name: string): boolean {
	return serviceContractSchema.safeParse({ ports: [], secret_env: [{ name, ref: "alethia/x" }] }).success;
}

describe("the closed sets", () => {
	it("generates the store CHECK from SECRET_ENV_STORES", () => {
		const m = /IN \(([^)]*)\)/.exec(checkSql("service_secret_env_store"));
		expect(m && [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1])).toEqual([...SECRET_ENV_STORES]);
	});
});

describe("the variable name", () => {
	const sqlRule = new RegExp(SECRET_ENV_NAME_PATTERN);

	it("is the design contract's rule, by behaviour, within the length bound", () => {
		const samples = ["STRIPE_KEY", "_x", "a1", "1A", "A-B", "A B", "", "é", "A.B", "sk_live_x", "K".repeat(SECRET_ENV_NAME_MAX_LENGTH)];
		const verdicts = samples.map((s) => [s, sqlRule.test(s) && s.length <= SECRET_ENV_NAME_MAX_LENGTH, contractAccepts(s)]);
		expect(verdicts.filter(([, db, contract]) => db !== contract)).toEqual([]);
	});

	it("puts that pattern and bound in the CHECK", () => {
		const text = checkSql("service_secret_env_env_name");
		expect(text).toContain(`'${SECRET_ENV_NAME_PATTERN}'`);
		expect(text).toContain(`BETWEEN 1 AND ${SECRET_ENV_NAME_MAX_LENGTH}`);
	});
});

describe("the reference", () => {
	it("is a generated column whose expression the migration carries verbatim", () => {
		const ref = getTableConfig(serviceSecretEnv).columns.find((c) => c.name === "ref");
		expect(ref?.generated?.type).toBe("always");
		const migration = readFileSync(join(MIGRATIONS, "0243_exotic_rictor.sql"), "utf8");
		expect(migration).toContain(`"ref" text GENERATED ALWAYS AS (${SECRET_ENV_REF_SQL}) STORED NOT NULL`);
	});
});

describe("the history trigger", () => {
	it("classifies every column as immutable or mutable, on purpose", () => {
		const columns = getTableConfig(serviceSecretEnv).columns.map((c) => c.name);
		const mutable = plpgsqlArray("service_secret_env_keep_history", "mutable");
		for (const m of mutable) expect(columns).toContain(m);
		const immutable = columns.filter((c) => !mutable.includes(c)).sort();
		expect(immutable).toEqual(
			[
				"id",
				"project_id",
				"environment_id",
				"service_name",
				"env_name",
				"store",
				"actor_kind",
				"actor_id",
				"via",
				"client",
				"credential_ref",
				"created_at",
			].sort(),
		);
	});

	it("records a writer only through the set_ columns it lists", () => {
		const setter = plpgsqlArray("service_secret_env_keep_history", "setter");
		const columns = getTableConfig(serviceSecretEnv).columns.map((c) => c.name);
		expect(setter.sort()).toEqual(columns.filter((c) => c.startsWith("set_")).sort());
	});
});
